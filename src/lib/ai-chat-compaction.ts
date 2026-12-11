import { sql } from "./db";
import {
  inferTopic,
  matchMemberIds,
  type AiActiveTopic,
  type MemberRef,
} from "./ai-debt-explanation";
import {
  mergeSourceRefs,
  parseSourceRefList,
  sourceRefsAccessible,
  type SourceRef,
} from "./ai-answer-links";
import { messageSourceRefs } from "./ai-expense-chat";

export interface CompactionSummaryV1 {
  schemaVersion: 1;
  activeTopic: AiActiveTopic;
  lastCounterpartyUserId: number | null;
  openIntent: string;
  userNotes: string[];
}

export interface CompactionRecord {
  id: number;
  version: number;
  throughMessageId: number;
  summary: CompactionSummaryV1;
  sourceRefs: SourceRef[];
  summaryChars: number;
  sourceMessageCount: number;
  sourceChars: number;
  createdAt: string;
}

export interface CompactionResult {
  latest: CompactionRecord | null;
  compactedThisTurn: boolean;
  overheadMs: number;
}

export const MAX_SUMMARY_CHARS = 1500;
export const COMPACTION_LOCK_KEY = 781161;
export const MAX_USER_NOTES = 4;
export const MAX_NOTE_CHARS = 160;
export const MAX_OPEN_INTENT_CHARS = 240;

export function compactionConfig(env: Record<string, string | undefined> = process.env): {
  triggerChars: number;
  minMessages: number;
  recentWindow: number;
} {
  const read = (value: string | undefined, fallback: number) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  };
  return {
    triggerChars: read(env.AI_CHAT_COMPACT_TRIGGER_CHARS, 16_000),
    minMessages: read(env.AI_CHAT_COMPACT_MIN_MESSAGES, 20),
    recentWindow: read(env.AI_CHAT_RECENT_WINDOW_MESSAGES, 10),
  };
}

export function sanitizeIntentText(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, "[link]")
    .replace(/\/groups\/\S+/gi, "[link]")
    .replace(/\b\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|CAD|AUD|JPY|INR|MXN|CNY|KRW|CHF|SEK|NZD|BRL)\b/gi, "[amount]")
    .replace(/[$€£¥₹]\s?\d[\d,]*(?:\.\d+)?/g, "[amount]")
    .replace(/\b\d[\d,]*(?:\.\d+)?\b/g, "[n]")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseCompactionSummary(raw: unknown): CompactionSummaryV1 | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.schemaVersion !== 1) return null;
  const topics: AiActiveTopic[] = ["expense_entry", "debt_explanation", "general"];
  if (typeof candidate.activeTopic !== "string" || !topics.includes(candidate.activeTopic as AiActiveTopic)) return null;
  const lastCounterpartyUserId = candidate.lastCounterpartyUserId === null || candidate.lastCounterpartyUserId === undefined
    ? null
    : Number(candidate.lastCounterpartyUserId);
  if (lastCounterpartyUserId !== null && !Number.isInteger(lastCounterpartyUserId)) return null;
  const openIntent = typeof candidate.openIntent === "string" ? candidate.openIntent : "";
  const userNotes = Array.isArray(candidate.userNotes)
    ? candidate.userNotes.filter((note): note is string => typeof note === "string")
    : [];
  return {
    schemaVersion: 1,
    activeTopic: candidate.activeTopic as AiActiveTopic,
    lastCounterpartyUserId,
    openIntent,
    userNotes,
  };
}

export function buildCompactionSummary(args: {
  previous: CompactionSummaryV1 | null;
  messages: { role: "user" | "assistant"; body: string }[];
  members: MemberRef[];
  viewerId: number;
}): CompactionSummaryV1 {
  const userMessages = args.messages
    .filter((message) => message.role === "user")
    .map((message) => message.body)
    .filter((body) => body.trim().length > 0);
  const memberIds = new Set(args.members.map((member) => member.id));
  let activeTopic: AiActiveTopic = args.previous?.activeTopic ?? "general";
  for (let index = userMessages.length - 1; index >= 0; index--) {
    const topic = inferTopic(userMessages[index]);
    if (topic !== "general") {
      activeTopic = topic;
      break;
    }
  }
  let lastCounterpartyUserId: number | null = null;
  let namedInNewerMessages = false;
  for (let index = userMessages.length - 1; index >= 0; index--) {
    const matched = matchMemberIds(userMessages[index], args.members, args.viewerId);
    if (matched.length === 1) {
      lastCounterpartyUserId = matched[0];
      namedInNewerMessages = true;
      break;
    }
    if (matched.length > 1) {
      namedInNewerMessages = true;
      break;
    }
  }
  if (!namedInNewerMessages) {
    const previous = args.previous?.lastCounterpartyUserId ?? null;
    lastCounterpartyUserId = previous !== null && memberIds.has(previous) ? previous : null;
  }
  const notes: string[] = [];
  for (const body of userMessages.slice(-MAX_USER_NOTES)) {
    const note = sanitizeIntentText(body).slice(0, MAX_NOTE_CHARS);
    if (note && !notes.includes(note)) notes.push(note);
  }
  const openIntent = sanitizeIntentText(userMessages.at(-1) ?? "").slice(0, MAX_OPEN_INTENT_CHARS);
  let summary: CompactionSummaryV1 = {
    schemaVersion: 1,
    activeTopic,
    lastCounterpartyUserId,
    openIntent,
    userNotes: notes,
  };
  while (JSON.stringify(summary).length > MAX_SUMMARY_CHARS) {
    if (summary.userNotes.length > 0) {
      summary = { ...summary, userNotes: summary.userNotes.slice(0, -1) };
      continue;
    }
    if (summary.openIntent.length > 40) {
      summary = { ...summary, openIntent: summary.openIntent.slice(0, Math.max(40, summary.openIntent.length - 80)) };
      continue;
    }
    summary = { ...summary, openIntent: summary.openIntent.slice(0, 40) };
    if (JSON.stringify(summary).length <= MAX_SUMMARY_CHARS) break;
    summary = { ...summary, openIntent: "" };
    break;
  }
  return summary;
}

function mapCompaction(row: Record<string, unknown> | undefined): CompactionRecord | null {
  if (!row) return null;
  const summary = parseCompactionSummary(row.summary_json);
  if (!summary) return null;
  if (row.source_refs === null) return null;
  const sourceRefs = row.source_refs === undefined ? [] : parseSourceRefList(row.source_refs);
  if (sourceRefs === null) return null;
  return {
    id: Number(row.id),
    version: Number(row.version),
    throughMessageId: Number(row.through_message_id),
    summary,
    sourceRefs,
    summaryChars: Number(row.summary_chars),
    sourceMessageCount: Number(row.source_message_count),
    sourceChars: Number(row.source_chars),
    createdAt: String(row.created_at),
  };
}

export async function loadLatestCompaction(conversationId: number): Promise<CompactionRecord | null> {
  const rows = await sql`
    SELECT id, version, through_message_id, summary_json, source_refs, summary_chars,
      source_message_count, source_chars, created_at
    FROM ai_chat_compactions
    WHERE conversation_id = ${conversationId}
    ORDER BY version DESC
    LIMIT 1`;
  return mapCompaction(rows[0]);
}

async function visibleCompaction(record: CompactionRecord | null, viewerId: number): Promise<CompactionRecord | null> {
  if (!record) return null;
  return (await sourceRefsAccessible(record.sourceRefs, viewerId)) ? record : null;
}

export async function maybeCompactConversation(args: {
  conversationId: number;
  currentUserMessageId: number;
  viewerId: number;
  groupId: number;
  groupName: string;
  members: MemberRef[];
}): Promise<CompactionResult> {
  const startedAt = Date.now();
  const config = compactionConfig();
  const [, compactionRows, messageRows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${COMPACTION_LOCK_KEY}::int, ${args.conversationId}::int)`,
    tx`
    SELECT id, version, through_message_id, summary_json, source_refs, summary_chars,
      source_message_count, source_chars, created_at
    FROM ai_chat_compactions
    WHERE conversation_id = ${args.conversationId}
    ORDER BY version DESC
    LIMIT 1`,
    tx`
    SELECT id, role, body, source_refs, COALESCE(evidence_links, '[]'::jsonb) AS evidence_links,
      length(body) AS chars,
      EXISTS (SELECT 1 FROM ai_chat_attachments a WHERE a.message_id = ai_chat_messages.id) AS has_receipt,
      (app_event->>'type' = 'expense_confirmed') AS is_confirmed
    FROM ai_chat_messages
    WHERE conversation_id = ${args.conversationId}
      AND status = 'complete'
      AND id < ${args.currentUserMessageId}
      AND id > COALESCE((
        SELECT through_message_id FROM ai_chat_compactions
        WHERE conversation_id = ${args.conversationId}
          AND source_refs IS NOT NULL
        ORDER BY version DESC
        LIMIT 1
      ), 0)
    ORDER BY id`,
  ]);
  const latest = mapCompaction(compactionRows[0] as Record<string, unknown> | undefined);
  const latestVersionAny = compactionRows[0] ? Number(compactionRows[0].version) : 0;
  const visibleLatest = await visibleCompaction(latest, args.viewerId);
  const uncompacted = messageRows as {
    id: number | string;
    role: string;
    body: string;
    source_refs?: unknown;
    evidence_links?: unknown;
    chars: number | string;
    has_receipt?: boolean;
    is_confirmed?: boolean;
  }[];
  if (uncompacted.length <= config.recentWindow) {
    return { latest: visibleLatest, compactedThisTurn: false, overheadMs: Date.now() - startedAt };
  }
  const lastConfirmedIndex = uncompacted.reduce(
    (last, message, index) => (message.is_confirmed === true ? index : last),
    -1
  );
  const activeReceiptIndex = uncompacted.findIndex(
    (message, index) => index > lastConfirmedIndex && message.has_receipt === true
  );
  const maxCompactEnd = activeReceiptIndex >= 0
    ? Math.min(uncompacted.length - config.recentWindow, activeReceiptIndex)
    : uncompacted.length - config.recentWindow;
  if (maxCompactEnd <= 0) {
    return { latest: visibleLatest, compactedThisTurn: false, overheadMs: Date.now() - startedAt };
  }
  const older = uncompacted.slice(0, maxCompactEnd);
  const olderChars = older.reduce((sum, message) => sum + Number(message.chars), 0);
  if (!(olderChars >= config.triggerChars || older.length >= config.minMessages)) {
    return { latest: visibleLatest, compactedThisTurn: false, overheadMs: Date.now() - startedAt };
  }
  const summary = buildCompactionSummary({
    previous: latest?.summary ?? null,
    messages: older.map((message) => ({ role: message.role as "user" | "assistant", body: message.body })),
    members: args.members,
    viewerId: args.viewerId,
  });
  const summaryJson = JSON.stringify(summary);
  const messageRefs: SourceRef[][] = [];
  for (const message of older) {
    if (message.role !== "assistant") continue;
    const parsed = messageSourceRefs(
      { role: message.role, source_refs: message.source_refs, evidence_links: message.evidence_links },
      args.groupId
    );
    if (parsed !== null) messageRefs.push(parsed);
  }
  const summaryRefs = mergeSourceRefs(visibleLatest?.sourceRefs ?? [], ...messageRefs);
  const summaryRefsJson = JSON.stringify(summaryRefs);
  const throughMessageId = Number(older[older.length - 1].id);
  const [, insertRows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${COMPACTION_LOCK_KEY}::int, ${args.conversationId}::int)`,
    tx`
      INSERT INTO ai_chat_compactions
        (conversation_id, version, through_message_id, summary_json, source_refs, summary_chars, source_message_count, source_chars)
      SELECT ${args.conversationId}, COALESCE((SELECT max(version) FROM ai_chat_compactions
          WHERE conversation_id = ${args.conversationId}), 0) + 1, ${throughMessageId},
        ${summaryJson}::jsonb, ${summaryRefsJson}::jsonb, ${summaryJson.length}, ${older.length}, ${olderChars}
      WHERE COALESCE((SELECT max(version) FROM ai_chat_compactions
          WHERE conversation_id = ${args.conversationId}), 0) = ${latestVersionAny}
        AND ${throughMessageId} > COALESCE((SELECT max(through_message_id) FROM ai_chat_compactions
          WHERE conversation_id = ${args.conversationId} AND source_refs IS NOT NULL), 0)
      ON CONFLICT (conversation_id, version) DO NOTHING
      RETURNING id, version, through_message_id, summary_json, source_refs, summary_chars,
        source_message_count, source_chars, created_at`,
  ]);
  const inserted = (insertRows ?? []) as Record<string, unknown>[];
  if (inserted.length === 0) {
    const refreshed = await loadLatestCompaction(args.conversationId);
    return {
      latest: await visibleCompaction(refreshed ?? latest, args.viewerId),
      compactedThisTurn: false,
      overheadMs: Date.now() - startedAt,
    };
  }
  return {
    latest: await visibleCompaction(mapCompaction(inserted[0]), args.viewerId),
    compactedThisTurn: true,
    overheadMs: Date.now() - startedAt,
  };
}
