import { sql } from "./db";
import { badRequest, forbidden, notFound } from "./api";
import { DomainError, invalidInput } from "./errors";
import { ExpenseBody, validateExpenseActors, validateExpenseShares, type ExpenseInput } from "./expenses";
import { convert } from "./fx";
import { fmtMoney } from "./money";
import {
  STALE_PREVIEW_MESSAGE,
  buildDraftPreview,
  coerceDraft,
  normalizeDraftInput,
  type AiDraftInput,
  type AiDraftPreview,
} from "./ai-expense-draft";
import type { AiChatGroupContext } from "./ai-expense-prompt";
import type { DebtEvidenceLink } from "./ai-debt-explanation";

export interface AiChatAccessRow {
  id: number | string;
  name: string;
  currency: string;
  is_member: boolean;
  ai_expense_chat_enabled: boolean;
  is_active: boolean;
}

export interface AiChatGroup {
  id: number;
  name: string;
  currency: string;
}

export interface AiConversationRow {
  id: number | string;
  group_id: number | string;
  user_id: number | string;
  updated_at?: string | null;
}

export interface AiChatAttachment {
  id: number;
  filename: string;
  mime: string;
  sizeBytes: number;
}

export interface AiChatMessage {
  id: number;
  role: "user" | "assistant";
  body: string;
  status: "complete" | "error";
  createdAt: string;
  attachments: AiChatAttachment[];
  links: DebtEvidenceLink[];
}

export interface AiChatDraftRow {
  id: number | string;
  state: "draft" | "confirmed" | "cancelled";
  draft_json: unknown;
  revision: string;
  confirm_request_id: string | null;
  confirmed_expense_id: number | string | null;
  created_at: string;
  updated_at: string;
}

export interface AiChatDraftResponse {
  id: number;
  state: "draft" | "confirmed" | "cancelled";
  fields: AiDraftInput | null;
  preview: AiDraftPreview | null;
  revision: string;
  confirmedExpenseId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConfirmOutcome {
  ok: true;
  expenseId: number | null;
  idempotent: boolean;
}

export interface ConfirmRow {
  prior_state: string | null;
  revision_matches: boolean | null;
  existing_request_id: string | null;
  new_expense_id: number | string | null;
  existing_expense_id: number | string | null;
}

export function assertAiChatAccess(row: AiChatAccessRow | undefined | null): AiChatGroup {
  if (!row) notFound("Group not found");
  if (!row.is_active) forbidden("Your account is no longer active");
  if (!row.is_member) forbidden("You are not a member of this group");
  if (!row.ai_expense_chat_enabled) forbidden("AI chat is not enabled for this group");
  return { id: Number(row.id), name: row.name, currency: row.currency };
}

export function assertConversationOwner(
  row: AiConversationRow | undefined | null,
  groupId: number,
  userId: number
): number {
  if (!row || Number(row.group_id) !== groupId || Number(row.user_id) !== userId) {
    notFound("Conversation not found");
  }
  return Number(row.id);
}

export function interpretConfirmResult(row: ConfirmRow | undefined, confirmRequestId: string): ConfirmOutcome {
  if (!row || row.prior_state === null) notFound("Expense preview not found");
  if (row.new_expense_id !== null && row.new_expense_id !== undefined) {
    return { ok: true, expenseId: Number(row.new_expense_id), idempotent: false };
  }
  if (row.prior_state === "confirmed") {
    if (row.existing_request_id === confirmRequestId || row.revision_matches === true) {
      return {
        ok: true,
        expenseId: row.existing_expense_id === null || row.existing_expense_id === undefined
          ? null
          : Number(row.existing_expense_id),
        idempotent: true,
      };
    }
    throw new DomainError("A newer version of this preview was already recorded.", 409);
  }
  if (row.prior_state === "cancelled") throw new DomainError("That expense preview was cancelled.", 409);
  if (row.revision_matches !== true) {
    throw new DomainError(STALE_PREVIEW_MESSAGE, 409);
  }
  throw new DomainError("That expense preview could not be recorded.", 409);
}

export async function requireAiChatGroup(groupId: number, userId: number): Promise<AiChatGroup> {
  const rows = await sql`
    SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${userId}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${userId} AND u.deleted_at IS NULL) AS is_active
    FROM groups g
    WHERE g.id = ${groupId}`;
  return assertAiChatAccess(rows[0] as AiChatAccessRow | undefined);
}

export async function loadAiChatContext(groupId: number, userId: number, groupName: string, currency: string): Promise<AiChatGroupContext> {
  const members = await sql`
    SELECT u.id, u.display_name, u.username
    FROM group_members gm
    JOIN users u ON u.id = gm.user_id
    WHERE gm.group_id = ${groupId}
    ORDER BY u.display_name, u.id`;
  const categories = await sql`
    SELECT id, name, icon FROM categories
    WHERE owner_id IS NULL OR owner_id = ${userId}
    ORDER BY owner_id NULLS FIRST, name`;
  return {
    groupId,
    groupName,
    currency,
    members: members.map((member) => ({
      id: Number(member.id),
      displayName: member.display_name as string,
      username: member.username as string,
    })),
    categories: categories.map((category) => ({
      id: Number(category.id),
      name: category.name as string,
      icon: (category.icon as string | null) ?? null,
    })),
  };
}

export async function loadConversation(groupId: number, userId: number): Promise<{ id: number; updatedAt: string | null } | null> {
  const rows = await sql`
    SELECT id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    FROM ai_chat_conversations
    WHERE group_id = ${groupId} AND user_id = ${userId}`;
  if (rows.length === 0) return null;
  return { id: Number(rows[0].id), updatedAt: (rows[0].updated_at as string | null) ?? null };
}

export async function ensureConversation(groupId: number, userId: number): Promise<number> {
  const rows = await sql`
    INSERT INTO ai_chat_conversations (group_id, user_id)
    VALUES (${groupId}, ${userId})
    ON CONFLICT (group_id, user_id) DO UPDATE SET updated_at = now()
    RETURNING id`;
  return Number(rows[0].id);
}

export const WITHHELD_DEBT_BODY =
  "Earlier balance explanation hidden because one or more referenced records are no longer accessible. Ask again for the current balance.";

export async function loadConversationMessages(
  conversationId: number,
  groupId: number,
  viewerId: number,
  limit = 50,
  beforeId: number | null = null
): Promise<{ messages: AiChatMessage[]; hasMore: boolean }> {
  const rows = await sql`
    SELECT m.id, m.role, m.body, m.status, m.created_at, COALESCE(m.evidence_links, '[]'::jsonb) AS evidence_links,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.filename, 'mime', a.mime, 'sizeBytes', a.size_bytes) ORDER BY a.id)
        FROM ai_chat_attachments a
        WHERE a.message_id = m.id
      ), '[]'::jsonb) AS attachments
    FROM ai_chat_messages m
    WHERE m.conversation_id = ${conversationId}
      AND (${beforeId}::bigint IS NULL OR m.id < ${beforeId})
    ORDER BY m.id DESC
    LIMIT ${limit + 1}`;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const messages: AiChatMessage[] = page.reverse().map((row) => {
    const links = Array.isArray(row.evidence_links) ? row.evidence_links as DebtEvidenceLink[] : [];
    return {
      id: Number(row.id),
      role: row.role as "user" | "assistant",
      body: row.body as string,
      status: row.status as "complete" | "error",
      createdAt: row.created_at as string,
      links: links
        .filter((link) => link && typeof link.href === "string" && link.href.startsWith(`/groups/${groupId}`))
        .map((link) => ({
          kind: link.kind,
          label: String(link.label ?? ""),
          href: link.href,
          recordId: link.recordId === null || link.recordId === undefined ? null : Number(link.recordId),
        })),
      attachments: ((row.attachments ?? []) as { id: number; filename: string; mime: string; sizeBytes: number }[]).map((attachment) => ({
        id: Number(attachment.id),
        filename: attachment.filename,
        mime: attachment.mime,
        sizeBytes: Number(attachment.sizeBytes),
      })),
    };
  });
  const recordIds = (kind: DebtEvidenceLink["kind"]) => [...new Set(messages.flatMap((message) =>
    message.role !== "assistant"
      ? []
      : message.links
        .filter((link) => link.kind === kind && link.recordId !== null)
        .map((link) => Number(link.recordId))
  ))];
  const expenseIds = recordIds("expense");
  const settlementIds = recordIds("repayment");
  const obligationIds = recordIds("adjustment");
  const liveExpenseIds = expenseIds.length > 0
    ? new Set((await sql`
        SELECT id FROM expenses
        WHERE id = ANY(${expenseIds}::bigint[]) AND group_id = ${groupId} AND unit_id IS NULL
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = expenses.group_id AND gm.user_id = ${viewerId})`
      ).map((row) => Number(row.id)))
    : new Set<number>();
  const liveSettlementIds = settlementIds.length > 0
    ? new Set((await sql`
        SELECT id FROM settlements
        WHERE id = ANY(${settlementIds}::bigint[]) AND group_id = ${groupId} AND unit_id IS NULL
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = settlements.group_id AND gm.user_id = ${viewerId})`
      ).map((row) => Number(row.id)))
    : new Set<number>();
  const liveObligationIds = obligationIds.length > 0
    ? new Set((await sql`
        SELECT id FROM group_obligations
        WHERE id = ANY(${obligationIds}::bigint[]) AND group_id = ${groupId}
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = group_obligations.group_id AND gm.user_id = ${viewerId})`
      ).map((row) => Number(row.id)))
    : new Set<number>();
  const accessible = (link: DebtEvidenceLink): boolean => {
    if (link.kind === "balances") return true;
    if (link.recordId === null) return false;
    if (link.kind === "expense") return liveExpenseIds.has(Number(link.recordId));
    if (link.kind === "repayment") return liveSettlementIds.has(Number(link.recordId));
    if (link.kind === "adjustment") return liveObligationIds.has(Number(link.recordId));
    return false;
  };
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const lost = message.links.some((link) => link.kind !== "balances" && !accessible(link));
    if (lost) {
      message.body = WITHHELD_DEBT_BODY;
      message.links = message.links.filter((link) => link.kind === "balances");
    } else {
      message.links = message.links.filter(accessible);
    }
  }
  return { messages, hasMore };
}

export async function loadRouterWindow(
  conversationId: number,
  afterMessageId: number | null,
  currentUserMessageId: number,
  limit: number
): Promise<{ role: "user" | "assistant"; body: string }[]> {
  const after = afterMessageId ?? 0;
  const rows = await sql`
    SELECT role, body FROM ai_chat_messages
    WHERE conversation_id = ${conversationId} AND status = 'complete'
      AND id > ${after} AND id < ${currentUserMessageId}
      AND NOT (role = 'assistant' AND evidence_links IS NOT NULL AND jsonb_array_length(evidence_links) > 0)
    ORDER BY id DESC
    LIMIT ${limit}`;
  return rows.reverse().map((row) => ({ role: row.role as "user" | "assistant", body: row.body as string }));
}

export async function loadRouterHistory(conversationId: number): Promise<{ role: "user" | "assistant"; body: string }[]> {
  const rows = await sql`
    SELECT role, body FROM ai_chat_messages
    WHERE conversation_id = ${conversationId} AND status = 'complete'
      AND NOT (role = 'assistant' AND evidence_links IS NOT NULL AND jsonb_array_length(evidence_links) > 0)
    ORDER BY id DESC
    LIMIT 16`;
  return rows.reverse().map((row) => ({ role: row.role as "user" | "assistant", body: row.body as string }));
}

export async function appendMessage(args: {
  conversationId: number;
  role: "user" | "assistant";
  body: string;
  status?: "complete" | "error";
  routerMeta?: unknown;
  evidenceLinks?: DebtEvidenceLink[];
}): Promise<number> {
  const status = args.status ?? "complete";
  const meta = args.routerMeta === undefined ? null : JSON.stringify(args.routerMeta);
  const links = args.evidenceLinks === undefined || args.evidenceLinks.length === 0
    ? null
    : JSON.stringify(args.evidenceLinks);
  const rows = await sql`
    INSERT INTO ai_chat_messages (conversation_id, role, body, status, router_meta, evidence_links)
    VALUES (${args.conversationId}, ${args.role}, ${args.body}, ${status}, ${meta}::jsonb, ${links}::jsonb)
    RETURNING id`;
  return Number(rows[0].id);
}

export async function insertChatAttachment(args: {
  conversationId: number;
  messageId: number;
  groupId: number;
  userId: number;
  filename: string;
  mime: string;
  data: Buffer;
}): Promise<number> {
  const rows = await sql`
    INSERT INTO ai_chat_attachments (conversation_id, message_id, group_id, user_id, filename, mime, size_bytes, data)
    VALUES (${args.conversationId}, ${args.messageId}, ${args.groupId}, ${args.userId}, ${args.filename}, ${args.mime}, ${args.data.length}, ${args.data})
    RETURNING id`;
  return Number(rows[0].id);
}

export async function loadActiveDraft(conversationId: number, userId: number): Promise<AiChatDraftResponse | null> {
  const rows = await sql`
    SELECT id, state, draft_json, confirm_request_id, confirmed_expense_id, created_at, updated_at,
      md5(draft_json::text) AS revision
    FROM ai_chat_drafts
    WHERE conversation_id = ${conversationId} AND user_id = ${userId} AND state = 'draft'
    ORDER BY id DESC
    LIMIT 1`;
  if (rows.length === 0) return null;
  return draftResponse(rows[0] as AiChatDraftRow);
}

export function draftResponse(row: AiChatDraftRow): AiChatDraftResponse {
  const coerced = coerceDraft(row.draft_json);
  let preview: AiDraftPreview | null = null;
  if (coerced.ok) {
    try {
      preview = buildDraftPreview(coerced.draft);
    } catch {
      preview = null;
    }
  }
  return {
    id: Number(row.id),
    state: row.state,
    fields: coerced.ok ? coerced.draft : null,
    preview,
    revision: row.revision,
    confirmedExpenseId: row.confirmed_expense_id === null ? null : Number(row.confirmed_expense_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function saveActiveDraft(args: {
  conversationId: number;
  groupId: number;
  userId: number;
  draft: AiDraftInput;
}): Promise<number> {
  const json = JSON.stringify(args.draft);
  const rows = await sql`
    INSERT INTO ai_chat_drafts (conversation_id, group_id, user_id, state, draft_json)
    VALUES (${args.conversationId}, ${args.groupId}, ${args.userId}, 'draft', ${json}::jsonb)
    ON CONFLICT (conversation_id) WHERE state = 'draft'
    DO UPDATE SET draft_json = EXCLUDED.draft_json, confirm_request_id = NULL, updated_at = now()
    RETURNING id`;
  if (!rows[0]) badRequest("Could not save the expense preview");
  return Number(rows[0].id);
}

export function parseDraftInput(
  raw: unknown,
  memberIds: Set<number>,
  allowedCategoryIds?: Set<number>,
  rejectUnknownCategory = false
): AiDraftInput {
  const coerced = coerceDraft(raw);
  if (!coerced.ok) invalidInput(`Please confirm the exact numbers: ${coerced.reason}.`);
  let draft = coerced.draft;
  if (draft.categoryId !== null && allowedCategoryIds && !allowedCategoryIds.has(draft.categoryId)) {
    if (rejectUnknownCategory) invalidInput("That category is not available to you.");
    draft = { ...draft, categoryId: null };
  }
  const parsed = ExpenseBody.parse({ ...draft, unitId: null });
  return normalizeDraftInput(parsed, memberIds);
}

export async function loadDraftForUser(
  draftId: number,
  conversationId: number,
  groupId: number,
  userId: number
): Promise<AiChatDraftRow> {
  const rows = await sql`
    SELECT id, state, draft_json, confirm_request_id, confirmed_expense_id, created_at, updated_at,
      md5(draft_json::text) AS revision
    FROM ai_chat_drafts
    WHERE id = ${draftId} AND conversation_id = ${conversationId} AND group_id = ${groupId} AND user_id = ${userId}`;
  if (rows.length === 0) notFound("Expense preview not found");
  return rows[0] as AiChatDraftRow;
}

export async function updateDraft(args: {
  draftId: number;
  conversationId: number;
  groupId: number;
  userId: number;
  draft: AiDraftInput;
  expectedRevision?: string;
}): Promise<AiChatDraftResponse> {
  const json = JSON.stringify(args.draft);
  const expectedRevision = args.expectedRevision ?? null;
  const rows = await sql`
    UPDATE ai_chat_drafts
    SET draft_json = ${json}::jsonb, updated_at = now()
    WHERE id = ${args.draftId} AND conversation_id = ${args.conversationId}
      AND group_id = ${args.groupId} AND user_id = ${args.userId} AND state = 'draft'
      AND (${expectedRevision}::text IS NULL OR md5(draft_json::text) = ${expectedRevision})
    RETURNING id, state, draft_json, confirm_request_id, confirmed_expense_id, created_at, updated_at,
      md5(draft_json::text) AS revision`;
  if (rows.length === 0) {
    throw new DomainError("This preview changed in another tab. Reload it before saving.", 409);
  }
  return draftResponse(rows[0] as AiChatDraftRow);
}

export async function cancelActiveDraft(conversationId: number, userId: number): Promise<boolean> {
  const rows = await sql`
    UPDATE ai_chat_drafts
    SET state = 'cancelled', updated_at = now()
    WHERE conversation_id = ${conversationId} AND user_id = ${userId} AND state = 'draft'
    RETURNING id`;
  return rows.length > 0;
}

export interface CancelOutcome {
  ok: true;
  cancelled: boolean;
}

export async function cancelDraft(args: {
  groupId: number;
  userId: number;
  conversationId: number;
  draftId: number;
}): Promise<CancelOutcome> {
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${args.groupId}::int)`,
    tx`
    WITH g AS (
      SELECT g.id FROM groups g
      WHERE g.id = ${args.groupId} AND g.ai_expense_chat_enabled
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.userId})
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${args.userId} AND u.deleted_at IS NULL)
    ),
    target AS (
      SELECT d.id, d.state FROM ai_chat_drafts d
      JOIN g ON g.id = d.group_id
      WHERE d.id = ${args.draftId} AND d.conversation_id = ${args.conversationId}
        AND d.group_id = ${args.groupId} AND d.user_id = ${args.userId}
      FOR UPDATE OF d
    ),
    upd AS (
      UPDATE ai_chat_drafts d SET state = 'cancelled', updated_at = now()
      FROM target t
      WHERE d.id = t.id AND t.state = 'draft'
      RETURNING d.id
    )
    SELECT (SELECT state FROM target) AS prior_state, EXISTS(SELECT 1 FROM upd) AS cancelled`,
  ]);
  const row = rows[0] as { prior_state: string | null; cancelled: boolean } | undefined;
  if (!row || row.prior_state === null) notFound("Expense preview not found");
  if (row.prior_state === "confirmed") throw new DomainError("That expense was already recorded.", 409);
  return { ok: true, cancelled: Boolean(row.cancelled) };
}

function sharesJson(shares: Map<number, number>, input: AiDraftInput): string {
  const rawByUser = new Map(input.participants.map((participant) => [participant.userId, participant.value ?? null]));
  return JSON.stringify(
    [...shares.entries()].map(([userId, cents]) => ({
      user_id: userId,
      share_cents: cents,
      raw_input: rawByUser.get(userId) ?? null,
    }))
  );
}

function itemsJson(input: AiDraftInput): string {
  if (input.splitMethod !== "itemized" || !input.items) return "[]";
  return JSON.stringify(
    input.items.map((item) => ({
      name: item.name.trim() || "Item",
      amount_cents: item.amountCents,
      participant_ids: item.participantIds,
    }))
  );
}

export async function confirmDraft(args: {
  groupId: number;
  groupCurrency: string;
  user: { id: number; displayName: string };
  conversationId: number;
  draftId: number;
  confirmRequestId: string;
  revision: string;
  draft: AiDraftInput;
}): Promise<ConfirmOutcome> {
  const memberIds = await validateExpenseActors(args.groupId, args.user.id, {
    payerId: args.draft.payerId,
    categoryId: args.draft.categoryId,
    participants: args.draft.participants,
  });
  const draft = normalizeDraftInput(args.draft, memberIds);
  const input: ExpenseInput = { ...draft, unitId: null };
  const shares = validateExpenseShares(memberIds, input);
  const { cents: convertedCents, rate } = await convert(draft.amountCents, draft.currency, args.groupCurrency);
  const actionText = `added "${draft.title}" (${fmtMoney(draft.amountCents, draft.currency)})`;
  const summary = `${args.user.displayName} ${actionText}`;
  const data = JSON.stringify({ actionText });
  const confirmationBody = `Recorded "${draft.title}" for ${fmtMoney(draft.amountCents, draft.currency)}.`;
  const draftJson = JSON.stringify(draft);
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${args.groupId}::int)`,
    tx`
    WITH g AS (
      SELECT g.id FROM groups g
      WHERE g.id = ${args.groupId} AND g.ai_expense_chat_enabled
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.user.id})
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${args.user.id} AND u.deleted_at IS NULL)
    ),
    target AS (
      SELECT d.id, d.state, d.confirmed_expense_id, d.confirm_request_id,
        md5(d.draft_json::text) = ${args.revision} AS revision_matches
      FROM ai_chat_drafts d
      JOIN g ON g.id = d.group_id
      WHERE d.id = ${args.draftId} AND d.conversation_id = ${args.conversationId}
        AND d.group_id = ${args.groupId} AND d.user_id = ${args.user.id}
      FOR UPDATE OF d
    ),
    share_rows AS (
      SELECT x.user_id, x.share_cents, x.raw_input
      FROM jsonb_to_recordset(${sharesJson(shares, draft)}::jsonb) AS x(user_id bigint, share_cents bigint, raw_input numeric)
    ),
    members_ok AS (
      SELECT 1 FROM g
      WHERE EXISTS (SELECT 1 FROM group_members WHERE group_id = ${args.groupId} AND user_id = ${draft.payerId})
        AND NOT EXISTS (
          SELECT 1 FROM share_rows sr
          WHERE NOT EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = ${args.groupId} AND gm.user_id = sr.user_id
          )
        )
    ),
    new_expense AS (
      INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate,
        expense_date, payer_id, category_id, notes, split_method, itemized_tax_cents, itemized_tip_cents, created_by)
      SELECT ${args.groupId}, ${draft.title}, ${draft.amountCents}, ${draft.currency}, ${convertedCents}, ${rate},
        ${draft.date}, ${draft.payerId}, ${draft.categoryId}, ${draft.notes}, ${draft.splitMethod},
        ${draft.splitMethod === "itemized" ? draft.itemizedTaxCents ?? 0 : 0},
        ${draft.splitMethod === "itemized" ? draft.itemizedTipCents ?? 0 : 0},
        ${args.user.id}
      FROM target t, members_ok
      WHERE t.state = 'draft' AND t.revision_matches
      RETURNING id
    ),
    ins_shares AS (
      INSERT INTO expense_shares (expense_id, user_id, share_cents, raw_input)
      SELECT e.id, s.user_id, s.share_cents, s.raw_input
      FROM new_expense e, share_rows s
      RETURNING 1
    ),
    ins_items AS (
      INSERT INTO expense_items (expense_id, name, amount_cents, participant_ids)
      SELECT e.id, x.name, x.amount_cents,
        ARRAY(SELECT jsonb_array_elements_text(x.participant_ids)::bigint)
      FROM new_expense e, jsonb_to_recordset(${itemsJson(draft)}::jsonb) AS x(name text, amount_cents bigint, participant_ids jsonb)
      RETURNING 1
    ),
    ins_activity AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${args.groupId}, ${args.user.id}, 'expense.added', ${summary},
        jsonb_set(${data}::jsonb, '{expenseId}', to_jsonb(e.id))
      FROM new_expense e
      RETURNING 1
    ),
    upd_draft AS (
      UPDATE ai_chat_drafts d
      SET state = 'confirmed', confirm_request_id = ${args.confirmRequestId}::uuid,
        confirmed_expense_id = ne.id, draft_json = ${draftJson}::jsonb, updated_at = now()
      FROM target t, new_expense ne
      WHERE d.id = t.id AND t.state = 'draft' AND t.revision_matches
      RETURNING d.id
    ),
    ins_confirmation AS (
      INSERT INTO ai_chat_messages (conversation_id, role, body, status)
      SELECT ${args.conversationId}, 'assistant', ${confirmationBody}, 'complete'
      FROM upd_draft
      RETURNING 1
    ),
    touch AS (
      UPDATE ai_chat_conversations SET updated_at = now()
      WHERE id = ${args.conversationId} AND EXISTS (SELECT 1 FROM upd_draft)
      RETURNING 1
    )
    SELECT
      (SELECT state FROM target) AS prior_state,
      (SELECT revision_matches FROM target) AS revision_matches,
      (SELECT confirm_request_id FROM target) AS existing_request_id,
      (SELECT id FROM new_expense) AS new_expense_id,
      (SELECT confirmed_expense_id FROM target) AS existing_expense_id`,
  ]);
  return interpretConfirmResult(rows[0] as ConfirmRow | undefined, args.confirmRequestId);
}
