import { sql } from "./db";
import type { NeonQueryFunctionInTransaction, NeonQueryInTransaction } from "@neondatabase/serverless";
import { badRequest, forbidden, notFound } from "./api";
import { AuthError, markSessionOwner, type SessionUser } from "./auth";
import { DomainError, invalidInput } from "./errors";
import { ExpenseBody, validateExpenseActors, validateExpenseShares, type ExpenseInput } from "./expenses";
import { convert } from "./fx";
import { fmtMoney } from "./money";
import {
  STALE_PREVIEW_MESSAGE,
  buildDraftPreview,
  coerceDraft,
  draftContentEquals,
  normalizeDraftInput,
  type AiDraftInput,
  type AiDraftPreview,
} from "./ai-expense-draft";
import { MAX_HISTORY_MESSAGES, type AiChatGroupContext } from "./ai-expense-prompt";
import {
  compactionConfig,
  compactionReadQueries,
  finishCompactionFromRows,
  mapCompactionRow,
  type CompactionResult,
} from "./ai-chat-compaction";
import type { DebtEvidenceLink } from "./ai-debt-explanation";
import type { EvidenceItem } from "./ai-answer-links";
import { composeFactAnswer, filterSubjectsForAccess, renderStoredAnswer, storedBreakdown, subjectRefs, withoutFactMarkers, type ComposedAnswerRecord, type EvidenceSubject } from "./ai-evidence";

type FactEvidence = EvidenceItem;
import { viewerDate } from "./viewer-time";
import {
  accessibleRefs,
  evidenceRef,
  mergeSourceRefs,
  parseRef,
  parseSourceRefList,
  refHrefWithPayment,
  refInfo,
  sourceRefKey,
  sourceRefsBatchAccessible,
  sourceRefsAccessible,
  sourceRefsFromEvidenceLinks,
  sourceRefsToRefInfos,
  storedLinkRef,
  type RefInfo,
  type RefKind,
  type SourceRef,
} from "./ai-answer-links";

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
  sourceRefs?: SourceRef[];
  clientRequestId?: string | null;
  requestState?: "answered" | "running" | "unfinished";
  sourceCount?: number;
  contributorSourceCount?: number;
  contextSourceCount?: number;
  check: AiLedgerCheck | null;
  event: AiAppEvent | null;
  proposal: AiProposal | null;
}

export interface AiCheckedFact {
  text: string;
  scope: "group" | "across_groups" | "total" | "hypothetical" | "record" | "aggregate" | "user_stated";
  hypothetical?: boolean;
  baseline?: boolean;
  groupId: number | null;
  groupName: string | null;
  informational: boolean;
  measure?: "total_spend" | "your_share";
  aggregateCount?: number;
  aggregateShareCount?: number;
  memberRefs?: string[];
  evidence: FactEvidence[];
}

export interface AiLedgerCheck {
  version?: 2;
  status?: "checked" | "partial" | "mismatch" | "none";
  facts?: AiCheckedFact[];
  subjects?: EvidenceSubject[];
  hiddenCount?: number;
  unsupported?: string[];
  explanation?: string;
  coverageNote?: string;
  answer?: ComposedAnswerRecord;
  draftAmount?: { amountCents: number; currency: string };
  receiptRead?: boolean;
  unchecked?: boolean;
  unverified?: string[];
  unverifiedReasons?: Record<string, "draft" | "ambiguous" | "commentary">;
  unverifiedCount?: number;
  unverifiedListedCount?: number;
  contradictions?: string[];
  appliesTo?: "original_suggestion";
}

export interface AiProposalSavedShare {
  userId: number;
  name: string;
  amountCents: number;
}

export interface AiProposalOriginalShare {
  userId: number;
  amountCents: number;
}

export interface AiProposalOriginal {
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  payerId: number;
  splitMethod: string;
  shares: AiProposalOriginalShare[];
}

export interface AiProposalSaved {
  expenseId: number;
  href: string;
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  payerName: string;
  payerId?: number | null;
  splitMethod?: string | null;
  shares: AiProposalSavedShare[];
  receipt?: { location: "private_chat"; messageId: number } | null;
}

export interface AiProposal {
  draftId: number;
  state: "pending" | "saved" | "cancelled" | "replaced";
  title: string;
  amountCents: number;
  currency: string;
  savedWithEdits: boolean;
  saved: AiProposalSaved | null;
  original: AiProposalOriginal | null;
}

export interface AiAppEvent {
  type: "expense_confirmed";
  expenseId: number;
  href: string;
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  receipt?: { location: "private_chat"; messageId: number } | null;
}

export interface AiChatDraftRow {
  id: number | string;
  group_id?: number | string;
  state: "draft" | "confirmed" | "cancelled" | "replaced";
  draft_json: unknown;
  proposal?: unknown;
  source_refs?: unknown;
  attempt_token?: string | null;
  receipt_message_id?: number | string | null;
  revision: string;
  confirm_request_id: string | null;
  confirmed_expense_id: number | string | null;
  created_at: string;
  updated_at: string;
}

export interface AiChatDraftResponse {
  id: number;
  state: "draft" | "confirmed" | "cancelled" | "replaced";
  fields: AiDraftInput | null;
  preview: AiDraftPreview | null;
  revision: string;
  confirmedExpenseId: number | null;
  proposal: AiDraftInput | null;
  edited: boolean;
  sourceRefs: SourceRef[];
  createdAt: string;
  updatedAt: string;
}

export interface ConfirmOutcome {
  ok: true;
  expenseId: number | null;
  idempotent: boolean;
  receipt: { location: "private_chat"; messageId: number } | null;
}

export interface ConfirmRow {
  prior_state: string | null;
  revision_matches: boolean | null;
  existing_request_id: string | null;
  new_expense_id: number | string | null;
  existing_expense_id: number | string | null;
  receipt_message_id?: number | string | null;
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
  const receipt = row.receipt_message_id === null || row.receipt_message_id === undefined
    ? null
    : { location: "private_chat" as const, messageId: Number(row.receipt_message_id) };
  if (row.new_expense_id !== null && row.new_expense_id !== undefined) {
    return { ok: true, expenseId: Number(row.new_expense_id), idempotent: false, receipt };
  }
  if (row.prior_state === "confirmed") {
    if (row.existing_request_id === confirmRequestId || row.revision_matches === true) {
      return {
        ok: true,
        expenseId: row.existing_expense_id === null || row.existing_expense_id === undefined
          ? null
          : Number(row.existing_expense_id),
        idempotent: true,
        receipt,
      };
    }
    throw new DomainError("A newer version of this preview was already recorded.", 409);
  }
  if (row.prior_state === "staged") {
    throw new DomainError("That expense preview expired before it was saved. Ask again for a fresh preview.", 409);
  }
  if (row.prior_state === "replaced") throw new DomainError("That expense preview was replaced by a newer one.", 409);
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

const sessionViewer = (token: string) => sql`(SELECT s.user_id FROM sessions s JOIN users su ON su.id = s.user_id
  WHERE s.token = ${token} AND s.expires_at > now() AND su.deleted_at IS NULL)`;

function aiChatContextFromRows(
  groupId: number,
  groupName: string,
  currency: string,
  memberRows: Record<string, unknown>[],
  categoryRows: Record<string, unknown>[],
): AiChatGroupContext {
  return {
    groupId,
    groupName,
    currency,
    members: memberRows.map((member) => ({
      id: Number(member.id),
      displayName: member.display_name as string,
      username: member.username as string,
    })),
    categories: categoryRows.map((category) => ({
      id: Number(category.id),
      name: category.name as string,
      icon: (category.icon as string | null) ?? null,
    })),
  };
}

export async function loadAiChatContext(groupId: number, userId: number, groupName: string, currency: string): Promise<AiChatGroupContext> {
  const [members, categories] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.display_name, u.username
      FROM group_members gm
      JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}
      ORDER BY u.display_name, u.id`,
    tx`SELECT id, name, icon FROM categories
      WHERE owner_id IS NULL OR owner_id = ${userId}
      ORDER BY owner_id NULLS FIRST, name`,
  ], { readOnly: true });
  return aiChatContextFromRows(groupId, groupName, currency, members, categories);
}

export interface AiChatTurnEntry {
  user: SessionUser;
  group: AiChatGroup;
  context: AiChatGroupContext;
}

export async function loadAiChatTurnEntryForToken(
  token: string,
  groupId: number,
): Promise<AiChatTurnEntry> {
  const viewer = sessionViewer(token);
  const [users, groups, memberRows, categoryRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL) AS is_active
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT u.id, u.display_name, u.username
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}
      ORDER BY u.display_name, u.id`,
    tx`SELECT id, name, icon FROM categories
      WHERE owner_id IS NULL OR owner_id = ${viewer}
      ORDER BY owner_id NULLS FIRST, name`,
  ], { readOnly: true });
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = assertAiChatAccess(groups[0] as AiChatAccessRow | undefined);
  return {
    user: {
      id: Number(user.id),
      username: user.username as string,
      displayName: user.display_name as string,
      inviteCode: user.invite_code as string,
    },
    group,
    context: aiChatContextFromRows(group.id, group.name, group.currency, memberRows, categoryRows),
  };
}

export interface AiChatDraftTarget {
  user: SessionUser;
  group: AiChatGroup;
  conversation: { id: number; updatedAt: string | null } | null;
  existing: AiChatDraftRow | null;
  context: AiChatGroupContext;
}

export async function loadAiChatDraftTargetForToken(
  token: string,
  groupId: number,
  draftId: number,
): Promise<AiChatDraftTarget> {
  const viewer = sessionViewer(token);
  const [users, groups, conversations, drafts, memberRows, categoryRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL) AS is_active
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM ai_chat_conversations WHERE group_id = ${groupId} AND user_id = ${viewer}`,
    tx`SELECT d.id, d.group_id, d.state, d.draft_json, d.proposal, d.source_refs, d.attempt_token,
        d.receipt_message_id, d.confirm_request_id, d.confirmed_expense_id, d.created_at, d.updated_at,
        md5(d.draft_json::text) AS revision
      FROM ai_chat_drafts d
      WHERE d.id = ${draftId} AND d.group_id = ${groupId} AND d.user_id = ${viewer}
        AND d.conversation_id = (
          SELECT c.id FROM ai_chat_conversations c WHERE c.group_id = ${groupId} AND c.user_id = ${viewer}
        )`,
    tx`SELECT u.id, u.display_name, u.username
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}
      ORDER BY u.display_name, u.id`,
    tx`SELECT id, name, icon FROM categories
      WHERE owner_id IS NULL OR owner_id = ${viewer}
      ORDER BY owner_id NULLS FIRST, name`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = assertAiChatAccess(groups[0] as AiChatAccessRow | undefined);
  const conversationRow = conversations[0];
  return {
    user: {
      id: Number(user.id),
      username: user.username as string,
      displayName: user.display_name as string,
      inviteCode: user.invite_code as string,
    },
    group,
    conversation: conversationRow
      ? { id: Number(conversationRow.id), updatedAt: (conversationRow.updated_at as string | null) ?? null }
      : null,
    existing: (drafts[0] as AiChatDraftRow | undefined) ?? null,
    context: aiChatContextFromRows(group.id, group.name, group.currency, memberRows, categoryRows),
  };
}

export interface CancelFoldedResult {
  userId: number;
  group: AiChatGroup;
  conversationExists: boolean;
  priorState: string | null;
  cancelled: boolean;
}

export async function cancelDraftForToken(args: {
  token: string;
  groupId: number;
  draftId: number;
}): Promise<CancelFoldedResult> {
  const viewer = sessionViewer(args.token);
  const [users, groups, conversations, , outcomes] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL) AS is_active
      FROM groups g WHERE g.id = ${args.groupId}`,
    tx`SELECT id FROM ai_chat_conversations WHERE group_id = ${args.groupId} AND user_id = ${viewer}`,
    tx`SELECT pg_advisory_xact_lock(${args.groupId}::int)`,
    tx`
    WITH g AS (
      SELECT g.id FROM groups g
      WHERE g.id = ${args.groupId} AND g.ai_expense_chat_enabled
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer})
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL)
    ),
    target AS (
      SELECT d.id, d.state FROM ai_chat_drafts d
      JOIN g ON g.id = d.group_id
      WHERE d.id = ${args.draftId}
        AND d.conversation_id = (
          SELECT c.id FROM ai_chat_conversations c WHERE c.group_id = ${args.groupId} AND c.user_id = ${viewer}
        )
        AND d.group_id = ${args.groupId} AND d.user_id = ${viewer}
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
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = assertAiChatAccess(groups[0] as AiChatAccessRow | undefined);
  const row = outcomes[0] as { prior_state: string | null; cancelled: boolean } | undefined;
  return {
    userId: Number(user.id),
    group,
    conversationExists: Boolean(conversations[0]),
    priorState: row?.prior_state ?? null,
    cancelled: Boolean(row?.cancelled),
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
  "Earlier answer hidden because one or more referenced records are no longer accessible. Ask again for the current information.";

function storedLink(value: unknown): DebtEvidenceLink | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const kinds: DebtEvidenceLink["kind"][] = [
    "expense", "payment", "repayment", "adjustment", "balances", "group", "person",
    "message", "recurring", "unit", "comment", "receipt", "activity", "notification", "nudge",
    "friend_request",
  ];
  if (typeof raw.kind !== "string" || !kinds.includes(raw.kind as DebtEvidenceLink["kind"])) return null;
  if (typeof raw.label !== "string" || typeof raw.href !== "string") return null;
  const recordId = raw.recordId === null || raw.recordId === undefined ? null : Number(raw.recordId);
  if (recordId !== null && !Number.isSafeInteger(recordId)) return null;
  const parsed = storedLinkRef({ kind: raw.kind as DebtEvidenceLink["kind"], href: raw.href, recordId });
  const groupId = raw.groupId === null || raw.groupId === undefined
    ? parsed && parsed.kind !== "balances" ? parsed.groupId : null
    : Number(raw.groupId);
  return {
    kind: raw.kind as DebtEvidenceLink["kind"],
    label: raw.label,
    href: raw.href,
    recordId,
    groupId: Number.isSafeInteger(groupId) ? groupId : null,
    groupName: typeof raw.groupName === "string" ? raw.groupName : null,
  };
}

function storedLinks(value: unknown): DebtEvidenceLink[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const links: DebtEvidenceLink[] = [];
  for (const item of value) {
    const link = storedLink(item);
    if (!link) return null;
    links.push(link);
  }
  return links;
}

function storedCheck(value: unknown): AiLedgerCheck | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (Array.isArray(raw.subjects)) {
    const breakdown = storedBreakdown(raw);
    if (!breakdown) return null;
    return {
      version: 2,
      subjects: breakdown.subjects,
      hiddenCount: breakdown.hiddenCount,
      unsupported: breakdown.unsupported,
      ...(breakdown.explanation !== undefined ? { explanation: breakdown.explanation } : {}),
      ...(breakdown.coverageNote !== undefined ? { coverageNote: breakdown.coverageNote } : {}),
      ...(breakdown.answer !== undefined ? { answer: breakdown.answer } : {}),
      ...(breakdown.draftAmount !== undefined ? { draftAmount: breakdown.draftAmount } : {}),
      ...(breakdown.receiptRead === true ? { receiptRead: true } : {}),
    };
  }
  if (raw.status !== "checked" && raw.status !== "partial" && raw.status !== "mismatch" && raw.status !== "none") return null;
  if (!Array.isArray(raw.facts)) return null;
  const facts: AiCheckedFact[] = [];
  for (const entry of raw.facts) {
    if (!entry || typeof entry !== "object") continue;
    const fact = entry as Record<string, unknown>;
    if (typeof fact.text !== "string") continue;
    const scope = fact.scope;
    if (scope !== "group" && scope !== "across_groups" && scope !== "total" && scope !== "hypothetical" && scope !== "record" && scope !== "aggregate" && scope !== "user_stated") {
      continue;
    }
    facts.push({
      text: fact.text,
      scope,
      ...(fact.hypothetical === true ? { hypothetical: true } : {}),
      ...(fact.baseline === true ? { baseline: true } : {}),
      groupId: fact.groupId === null || fact.groupId === undefined ? null : Number(fact.groupId),
      groupName: typeof fact.groupName === "string" ? fact.groupName : null,
      informational: fact.informational === true,
      ...(fact.measure === "total_spend" || fact.measure === "your_share" ? { measure: fact.measure } : {}),
      ...(Number.isFinite(Number(fact.aggregateCount)) ? { aggregateCount: Number(fact.aggregateCount) } : {}),
      ...(Number.isFinite(Number(fact.aggregateShareCount)) ? { aggregateShareCount: Number(fact.aggregateShareCount) } : {}),
      ...(scope === "aggregate" && Array.isArray(fact.memberRefs)
        ? { memberRefs: fact.memberRefs.filter((item): item is string => typeof item === "string") }
        : {}),
      evidence: storedEvidence(fact.evidence),
    });
  }
  const unverified = Array.isArray(raw.unverified) ? raw.unverified.filter((item): item is string => typeof item === "string") : [];
  const unverifiedReasons: Record<string, "draft" | "ambiguous" | "commentary"> = {};
  if (raw.unverifiedReasons && typeof raw.unverifiedReasons === "object" && !Array.isArray(raw.unverifiedReasons)) {
    for (const [text, reason] of Object.entries(raw.unverifiedReasons as Record<string, unknown>)) {
      if (reason === "draft" || reason === "ambiguous" || reason === "commentary") unverifiedReasons[text] = reason;
    }
  }
  const unverifiedCount = Number(raw.unverifiedCount);
  const unverifiedListedCount = Number(raw.unverifiedListedCount);
  return {
    status: raw.status,
    facts,
    unverified,
    ...(Object.keys(unverifiedReasons).length > 0 ? { unverifiedReasons } : {}),
    unverifiedCount: Number.isFinite(unverifiedCount) && unverifiedCount >= 0 ? unverifiedCount : unverified.length,
    unverifiedListedCount: Number.isFinite(unverifiedListedCount) && unverifiedListedCount >= 0
      ? unverifiedListedCount
      : unverified.length,
    contradictions: Array.isArray(raw.contradictions)
      ? raw.contradictions.filter((item): item is string => typeof item === "string")
      : [],
    ...(raw.appliesTo === "original_suggestion" ? { appliesTo: "original_suggestion" as const } : {}),
  };
}

function storedEvidence(value: unknown): FactEvidence[] {
  if (!Array.isArray(value)) return [];
  const out: FactEvidence[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (typeof raw.kind !== "string" || typeof raw.label !== "string" || typeof raw.href !== "string") continue;
    const recordId = raw.recordId === null || raw.recordId === undefined ? null : Number(raw.recordId);
    const groupId = raw.groupId === null || raw.groupId === undefined ? null : Number(raw.groupId);
    out.push({
      kind: raw.kind,
      label: raw.label,
      href: raw.href,
      recordId: Number.isSafeInteger(recordId) ? recordId : null,
      groupId: Number.isSafeInteger(groupId) ? groupId : null,
      groupName: typeof raw.groupName === "string" ? raw.groupName : null,
    });
  }
  return out;
}

function storedEvent(value: unknown, groupId: number): AiAppEvent | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== "expense_confirmed") return null;
  const expenseId = Number(raw.expenseId);
  if (!Number.isSafeInteger(expenseId) || expenseId <= 0) return null;
  if (typeof raw.title !== "string" || typeof raw.currency !== "string" || typeof raw.date !== "string") return null;
  const amountCents = Number(raw.amountCents);
  if (!Number.isFinite(amountCents)) return null;
  const receipt = raw.receipt && typeof raw.receipt === "object"
    ? (() => {
      const candidate = raw.receipt as Record<string, unknown>;
      const messageId = Number(candidate.messageId);
      return candidate.location === "private_chat" && Number.isSafeInteger(messageId) && messageId > 0
        ? { location: "private_chat" as const, messageId }
        : null;
    })()
    : null;
  return {
    type: "expense_confirmed",
    expenseId,
    href: `/groups/${groupId}?expense=${expenseId}`,
    title: raw.title,
    amountCents,
    currency: raw.currency,
    date: raw.date,
    ...(receipt ? { receipt } : {}),
  };
}

function proposalFromRow(row: Record<string, unknown>): AiProposal | null {
  const draftId = Number(row.proposal_draft_id);
  if (!Number.isSafeInteger(draftId) || draftId <= 0) return null;
  if (typeof row.proposal_state !== "string") return null;
  const source = row.proposal_json ?? row.proposal_draft_json;
  const coerced = coerceDraft(source);
  if (!coerced.ok) return null;
  const superseded = row.proposal_superseded === true;
  const state: AiProposal["state"] = superseded
    ? "replaced"
    : row.proposal_state === "replaced"
      ? "replaced"
      : row.proposal_state === "confirmed"
        ? "saved"
        : row.proposal_state === "cancelled"
          ? "cancelled"
          : "pending";
  let saved: AiProposalSaved | null = null;
  if (state === "saved" && row.proposal_saved && typeof row.proposal_saved === "object") {
    const raw = row.proposal_saved as Record<string, unknown>;
    const expenseId = Number(raw.expenseId);
    const groupId = Number(raw.groupId);
    const amountCents = Number(raw.amountCents);
    if (Number.isSafeInteger(expenseId) && expenseId > 0 && Number.isSafeInteger(groupId) && groupId > 0 &&
      Number.isFinite(amountCents) && typeof raw.title === "string" && typeof raw.currency === "string" &&
      typeof raw.date === "string" && typeof raw.payerName === "string") {
      const shares: AiProposalSavedShare[] = Array.isArray(raw.shares)
        ? raw.shares.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const share = entry as Record<string, unknown>;
          const userId = Number(share.userId);
          const shareCents = Number(share.amountCents);
          if (!Number.isSafeInteger(userId) || !Number.isFinite(shareCents) || typeof share.name !== "string") return [];
          return [{ userId, name: share.name, amountCents: shareCents }];
        })
        : [];
      const receiptMessageId = Number(row.proposal_receipt_message_id);
      saved = {
        expenseId,
        href: `/groups/${groupId}?expense=${expenseId}`,
        title: raw.title,
        amountCents,
        currency: raw.currency,
        date: raw.date,
        payerName: raw.payerName,
        payerId: raw.payerId === null || raw.payerId === undefined ? null : Number(raw.payerId),
        splitMethod: typeof raw.splitMethod === "string" ? raw.splitMethod : null,
        shares,
        receipt: Number.isSafeInteger(receiptMessageId) && receiptMessageId > 0
          ? { location: "private_chat", messageId: receiptMessageId }
          : null,
      };
    }
  }
  let original: AiProposalOriginal | null = null;
  try {
    const preview = buildDraftPreview(coerced.draft);
    original = {
      title: coerced.draft.title,
      amountCents: coerced.draft.amountCents,
      currency: coerced.draft.currency,
      date: coerced.draft.date,
      payerId: coerced.draft.payerId,
      splitMethod: coerced.draft.splitMethod,
      shares: preview.computedShares.map((share) => ({ userId: share.userId, amountCents: share.shareCents })),
    };
  } catch {
    original = null;
  }
  let savedWithEdits = false;
  if (state === "saved" && saved) {
    const shareMap = new Map(saved.shares.map((share) => [share.userId, share.amountCents]));
    const expectedToCents = (input: AiDraftInput): Map<number, number> => {
      const preview = buildDraftPreview(input);
      return new Map(preview.computedShares.map((share) => [share.userId, share.shareCents]));
    };
    let draftShareCents: Map<number, number> | null = null;
    try {
      draftShareCents = expectedToCents(coerced.draft);
    } catch {
      draftShareCents = null;
    }
    const sharesMatch = draftShareCents !== null &&
      draftShareCents.size === shareMap.size &&
      [...draftShareCents.entries()].every(([userId, cents]) => shareMap.get(userId) === cents);
    savedWithEdits =
      saved.title !== coerced.draft.title ||
      saved.amountCents !== coerced.draft.amountCents ||
      saved.currency !== coerced.draft.currency ||
      saved.date !== coerced.draft.date ||
      (saved.payerId !== null && saved.payerId !== undefined && saved.payerId !== coerced.draft.payerId) ||
      (saved.splitMethod !== null && saved.splitMethod !== undefined && saved.splitMethod !== coerced.draft.splitMethod) ||
      !sharesMatch;
  }
  return {
    draftId,
    state,
    title: coerced.draft.title,
    amountCents: coerced.draft.amountCents,
    currency: coerced.draft.currency,
    savedWithEdits,
    saved,
    original,
  };
}

export function proposalHistoryNote(proposal: AiProposal | null): {
  draftId: number;
  state: AiProposal["state"];
  recorded: boolean;
  savedExpense?: {
    expenseId: number;
    href: string;
    title: string;
    amountCents: number;
    currency: string;
    date: string;
    payerName: string;
    payerId: number | null;
    splitMethod: string | null;
    shares: AiProposalSavedShare[];
  } | null;
  originalSuggestion?: {
    label: "Superseded original - never recorded";
    status: "superseded_original";
    neverRecorded: true;
    title: string;
    amountCents: number;
    currency: string;
    date: string;
    payerId: number;
    splitMethod: string;
    shares: AiProposalOriginalShare[];
  };
  suggestion?: {
    title: string;
    amountCents: number;
    currency: string;
    date: string;
    payerId: number;
    splitMethod: string;
    shares: AiProposalOriginalShare[];
  };
  nothingWasRecorded?: true;
} | null {
  if (!proposal) return null;
  if (proposal.state === "saved") {
    if (!proposal.saved) {
      return { draftId: proposal.draftId, state: "saved", recorded: true, savedExpense: null };
    }
    return {
      draftId: proposal.draftId,
      state: "saved",
      recorded: true,
      savedExpense: {
        expenseId: proposal.saved.expenseId,
        href: proposal.saved.href,
        title: proposal.saved.title,
        amountCents: proposal.saved.amountCents,
        currency: proposal.saved.currency,
        date: proposal.saved.date,
        payerName: proposal.saved.payerName,
        payerId: proposal.saved.payerId ?? null,
        splitMethod: proposal.saved.splitMethod ?? null,
        shares: proposal.saved.shares,
      },
      ...(proposal.savedWithEdits && proposal.original
        ? {
          originalSuggestion: {
            label: "Superseded original - never recorded" as const,
            status: "superseded_original" as const,
            neverRecorded: true as const,
            ...proposal.original,
          },
        }
        : {}),
    };
  }
  if (proposal.state === "pending" && proposal.original) {
    return {
      draftId: proposal.draftId,
      state: "pending",
      recorded: false,
      suggestion: proposal.original,
    };
  }
  return {
    draftId: proposal.draftId,
    state: proposal.state,
    recorded: false,
    nothingWasRecorded: true,
  };
}

export function sourceContributorKeys(check: AiLedgerCheck | null): Set<string> {
  const contributors = new Set<string>();
  if (check === null) return contributors;
  for (const subject of check.subjects ?? []) {
    if (subject.kind === "record") {
      contributors.add(`${subject.recordKind}:${subject.recordId}`);
    } else if (subject.kind === "balance") {
      for (const entry of subject.contributing) contributors.add(`${entry.kind}:${entry.recordId}`);
      for (const ref of subject.contributingRefs ?? []) contributors.add(ref);
    } else if (subject.kind === "aggregate") {
      for (const entry of subject.records ?? []) contributors.add(`${entry.kind}:${entry.recordId}`);
      for (const ref of subject.recordRefs ?? []) contributors.add(ref);
    }
  }
  for (const fact of check.facts ?? []) {
    const evidence = fact.evidence ?? [];
    for (const item of evidence) {
      const ref = evidenceRef(item);
      if (ref) contributors.add(ref.ref);
    }
    for (const ref of fact.memberRefs ?? []) {
      contributors.add(ref);
    }
  }
  return contributors;
}

export function messageSourceRefs(
  row: { role: string; source_refs?: unknown; evidence_links?: unknown },
  conversationGroupId: number
): SourceRef[] | null {
  if (row.role === "user") return [];
  if (row.source_refs !== null && row.source_refs !== undefined) {
    return parseSourceRefList(row.source_refs);
  }
  const links = storedLinks(row.evidence_links);
  if (links === null) return null;
  const linkRefs = sourceRefsFromEvidenceLinks(links);
  if (linkRefs === null) return null;
  return mergeSourceRefs(
    [{ ref: `group:${conversationGroupId}`, groupId: conversationGroupId }],
    linkRefs
  );
}

export function messageEvidenceRefs(row: { evidence_refs?: unknown }): SourceRef[] {
  if (row.evidence_refs === null || row.evidence_refs === undefined) return [];
  return parseSourceRefList(row.evidence_refs) ?? [];
}

export function draftSourceRefs(
  row: { source_refs?: unknown; group_id?: unknown },
  fallbackGroupId: number
): SourceRef[] | null {
  if (row.source_refs !== null && row.source_refs !== undefined) {
    return parseSourceRefList(row.source_refs);
  }
  const rawGroupId = row.group_id ?? fallbackGroupId;
  const groupId = Number(rawGroupId);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return null;
  return [{ ref: `group:${groupId}`, groupId }];
}

export async function draftIsAccessible(
  row: { source_refs?: unknown; group_id?: unknown },
  viewerId: number,
  fallbackGroupId: number
): Promise<boolean> {
  const refs = draftSourceRefs(row, fallbackGroupId);
  if (refs === null) return false;
  if (refs.every((ref) => ref.ref === `group:${fallbackGroupId}` && ref.groupId === fallbackGroupId)) return true;
  return sourceRefsAccessible(refs, viewerId);
}

function filterDisplayLinks(messages: AiChatMessage[]): void {
  for (const message of messages) {
    const deps = new Set((message.sourceRefs ?? []).map((source) => sourceRefKey(source)));
    message.links = message.links.filter((link) => {
      const parsed = storedLinkRef(link);
      if (!parsed) return false;
      if (parsed.kind === "balances") {
        return parsed.groupId !== null &&
          deps.has(sourceRefKey({ ref: `group:${parsed.groupId}`, groupId: parsed.groupId }));
      }
      return deps.has(sourceRefKey({ ref: `${parsed.kind}:${parsed.id}`, groupId: parsed.groupId }));
    });
  }
}

function collectDisplayEvidenceInfos(
  messages: AiChatMessage[],
  dependencies: Set<string>[],
  viewerId: number,
  knownMemberGroupIds?: ReadonlySet<number>,
): Map<string, RefInfo> {
  const infos = new Map<string, RefInfo>();
  const isKnownGroup = (kind: RefKind, id: number) =>
    kind === "group" && knownMemberGroupIds?.has(id) === true;
  messages.forEach((message, index) => {
    const deps = dependencies[index];
    for (const link of message.links) {
      const parsed = storedLinkRef(link);
      if (!parsed) continue;
      if (parsed.kind === "balances") {
        if (
          parsed.groupId !== null &&
          !isKnownGroup("group", parsed.groupId) &&
          !deps.has(sourceRefKey({ ref: `group:${parsed.groupId}`, groupId: parsed.groupId }))
        ) {
          const info = refInfo("group", parsed.groupId, link.label, parsed.groupId);
          infos.set(sourceRefKey({ ref: info.ref, groupId: info.groupId }), info);
        }
        continue;
      }
      if (parsed.kind === "person" && parsed.id === viewerId) continue;
      if (isKnownGroup(parsed.kind, parsed.id)) continue;
      const key = sourceRefKey({ ref: `${parsed.kind}:${parsed.id}`, groupId: parsed.groupId });
      if (!deps.has(key)) {
        infos.set(key, refInfo(parsed.kind, parsed.id, link.label, parsed.groupId));
      }
    }
    for (const fact of message.check?.facts ?? []) {
      for (const item of fact.evidence) {
        const ref = evidenceRef(item);
        if (!ref) continue;
        if (ref.kind === "person" && ref.recordId === viewerId) continue;
        if (ref.recordId !== null && isKnownGroup(ref.kind, ref.recordId)) continue;
        const key = sourceRefKey({ ref: ref.ref, groupId: ref.groupId });
        if (!deps.has(key)) infos.set(key, ref);
      }
    }
    for (const entry of subjectRefs(message.check?.subjects ?? [])) {
      const recordId = Number(entry.recordId);
      if (entry.kind === "person" && recordId === viewerId) continue;
      if (isKnownGroup(entry.kind as RefKind, recordId)) continue;
      const key = sourceRefKey({ ref: entry.ref, groupId: entry.groupId });
      // Person refs in source_refs are skipped by sourceRefsBatchAccessible, so recheck
      // non-viewer people referenced by subjects even when present in deps.
      if (entry.kind === "person" || !deps.has(key)) {
        infos.set(key, refInfo(entry.kind as RefKind, recordId, entry.label, entry.groupId));
      }
    }
  });
  return infos;
}

function applyDisplayEvidenceAccess(
  messages: AiChatMessage[],
  dependencies: Set<string>[],
  accessible: ReadonlySet<string>,
  knownMemberGroupIds?: ReadonlySet<number>,
): void {
  const hasRef = (kind: RefKind, id: number) =>
    (kind === "group" && knownMemberGroupIds?.has(id) === true) ||
    accessible.has(`${kind}:${id}`);
  const accessibleWithKnown = new Set<string>(accessible);
  for (const groupId of knownMemberGroupIds ?? []) {
    accessibleWithKnown.add(`group:${groupId}`);
  }
  const accessiblePeople = new Set<string>();
  for (const ref of accessible) {
    if (ref.startsWith("person:")) accessiblePeople.add(ref);
  }
  messages.forEach((message, index) => {
    const deps = dependencies[index];
    message.links = message.links.filter((link) => {
      const parsed = storedLinkRef(link);
      if (!parsed) return false;
      if (parsed.kind === "balances") {
        if (parsed.groupId === null) return false;
        return deps.has(sourceRefKey({ ref: `group:${parsed.groupId}`, groupId: parsed.groupId })) ||
          hasRef("group", parsed.groupId);
      }
      return deps.has(sourceRefKey({ ref: `${parsed.kind}:${parsed.id}`, groupId: parsed.groupId })) ||
        hasRef(parsed.kind, parsed.id);
    });
    if (message.check) {
      message.check.facts = (message.check.facts ?? []).map((fact) => ({
        ...fact,
        evidence: fact.evidence.filter((item) => {
          const ref = evidenceRef(item);
          if (!ref || ref.recordId === null) return false;
          return deps.has(sourceRefKey({ ref: ref.ref, groupId: ref.groupId })) ||
            hasRef(ref.kind, ref.recordId);
        }),
      }));
      if (message.check.subjects) {
        const depRefs = new Set([...deps].map((key) => key.split("|")[0]));
        const before = message.check.subjects.length;
        const visible = filterSubjectsForAccess(
          message.check.subjects,
          new Set([...accessibleWithKnown, ...depRefs]),
          accessiblePeople
        );
        message.check.subjects = visible;
        message.check.hiddenCount = (message.check.hiddenCount ?? 0) + Math.max(0, before - visible.length);
      }
    }
  });
}

async function recheckDisplayEvidence(
  messages: AiChatMessage[],
  viewerId: number,
  precomputedAccess?: ReadonlySet<string>,
  knownMemberGroupIds?: ReadonlySet<number>,
): Promise<void> {
  const dependencies = messages.map((message) =>
    new Set((message.sourceRefs ?? []).map((source) => sourceRefKey(source)))
  );
  const infos = collectDisplayEvidenceInfos(messages, dependencies, viewerId, knownMemberGroupIds);
  if (infos.size === 0 && !precomputedAccess) return;
  if (infos.size === 0) {
    applyDisplayEvidenceAccess(messages, dependencies, precomputedAccess!, knownMemberGroupIds);
    return;
  }
  const accessible = precomputedAccess ?? await accessibleRefs([...infos.values()], viewerId);
  applyDisplayEvidenceAccess(messages, dependencies, accessible, knownMemberGroupIds);
}

export function conversationMessagesQuery(
  query: NeonQueryFunctionInTransaction<false, false>,
  conversationId: number,
  viewerId: number,
  limit: number,
  beforeId: number | null = null
) {
  return query`
    SELECT m.id, m.role, m.body, m.status, m.created_at, m.source_refs, m.evidence_refs, m.ledger_check, m.app_event, m.client_request_id, m.claim_expires_at,
      CASE WHEN m.role = 'user' AND m.client_request_id IS NOT NULL THEN
        CASE
          WHEN EXISTS (
            SELECT 1 FROM ai_chat_messages reply
            WHERE reply.conversation_id = m.conversation_id AND reply.role = 'assistant'
              AND reply.client_request_id = m.client_request_id
          ) THEN 'answered'
          WHEN m.claim_expires_at IS NOT NULL AND m.claim_expires_at > now() THEN 'running'
          ELSE 'unfinished'
        END
      END AS request_state,
      COALESCE(m.evidence_links, '[]'::jsonb) AS evidence_links,
      m.proposal_draft_id, (d.state) AS proposal_state, (d.draft_json) AS proposal_draft_json, (d.receipt_message_id) AS proposal_receipt_message_id,
      (d.proposal) AS proposal_json, (d.confirmed_expense_id) AS proposal_expense_id,
      CASE WHEN m.proposal_draft_id IS NULL THEN NULL ELSE EXISTS (
        SELECT 1 FROM ai_chat_messages later
        WHERE later.conversation_id = m.conversation_id
          AND later.proposal_draft_id = m.proposal_draft_id AND later.id > m.id
      ) END AS proposal_superseded,
      CASE WHEN d.state = 'confirmed' AND d.confirmed_expense_id IS NOT NULL THEN (
        SELECT jsonb_build_object(
          'expenseId', e.id, 'groupId', e.group_id, 'title', e.title,
          'amountCents', e.amount_cents, 'currency', e.currency,
          'date', to_char(e.expense_date, 'YYYY-MM-DD'), 'payerName', p.display_name,
          'payerId', e.payer_id, 'splitMethod', e.split_method,
          'shares', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('userId', es.user_id, 'name', u.display_name, 'amountCents', es.share_cents) ORDER BY es.user_id)
            FROM expense_shares es JOIN users u ON u.id = es.user_id WHERE es.expense_id = e.id
          ), '[]'::jsonb)
        )
        FROM expenses e JOIN users p ON p.id = e.payer_id
        WHERE e.id = d.confirmed_expense_id
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewerId})
      ) END AS proposal_saved,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', a.id, 'filename', a.filename, 'mime', a.mime, 'sizeBytes', a.size_bytes) ORDER BY a.id)
        FROM ai_chat_attachments a
        WHERE a.message_id = m.id
      ), '[]'::jsonb) AS attachments
    FROM ai_chat_messages m
    LEFT JOIN ai_chat_drafts d ON d.id = m.proposal_draft_id
    WHERE m.conversation_id = ${conversationId}
      AND (${beforeId}::bigint IS NULL OR m.id < ${beforeId})
    ORDER BY m.id DESC
    LIMIT ${limit + 1}`;
}

export async function loadConversationMessages(
  conversationId: number,
  groupId: number,
  viewerId: number,
  limit = 50,
  beforeId: number | null = null
): Promise<{ messages: AiChatMessage[]; hasMore: boolean }> {
  const rows = await conversationMessagesQuery(sql, conversationId, viewerId, limit, beforeId);
  return mapConversationMessages(rows, groupId, viewerId, limit);
}

interface PreparedConversationPage {
  messages: AiChatMessage[];
  hasMore: boolean;
  sourceRefsByMessage: (SourceRef[] | null)[];
  sourceInfosByMessage: (RefInfo[] | null)[];
  evidenceRefsByMessage: SourceRef[][];
  evidenceInfosByMessage: (RefInfo[] | null)[];
  unionInfos: RefInfo[];
}

function prepareConversationMessages(
  rows: Awaited<ReturnType<typeof conversationMessagesQuery>>,
  groupId: number,
  viewerId: number,
  limit: number,
  knownMemberGroupIds?: ReadonlySet<number>,
): PreparedConversationPage {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const sourceRows = new Map(page.map((row) => [Number(row.id), row]));
  const messages: AiChatMessage[] = page.reverse().map((row) => {
    const links = Array.isArray(row.evidence_links)
      ? (row.evidence_links as unknown[]).map(storedLink).filter((link): link is DebtEvidenceLink => link !== null)
      : [];
    const event = storedEvent(row.app_event, groupId);
    const receiptMessageId = Number(row.proposal_receipt_message_id);
    if (event && !event.receipt && Number.isSafeInteger(receiptMessageId) && receiptMessageId > 0) {
      event.receipt = { location: "private_chat", messageId: receiptMessageId };
    }
    return {
      id: Number(row.id),
      role: row.role as "user" | "assistant",
      body: row.body as string,
      status: row.status === "mismatch" ? "complete" : row.status as "complete" | "error",
      createdAt: row.created_at as string,
      links,
      sourceRefs: undefined,
      clientRequestId: row.client_request_id === null || row.client_request_id === undefined ? null : String(row.client_request_id),
      ...(row.request_state === "answered" || row.request_state === "running" || row.request_state === "unfinished"
        ? { requestState: row.request_state as "answered" | "running" | "unfinished" }
        : {}),
      check: storedCheck(row.ledger_check),
      event,
      proposal: proposalFromRow(row as Record<string, unknown>),
      attachments: ((row.attachments ?? []) as { id: number; filename: string; mime: string; sizeBytes: number }[]).map((attachment) => ({
        id: Number(attachment.id),
        filename: attachment.filename,
        mime: attachment.mime,
        sizeBytes: Number(attachment.sizeBytes),
      })),
    };
  });
  const latestProposal = new Map<number, number>();
  for (const message of messages) {
    if (!message.proposal) continue;
    const latest = latestProposal.get(message.proposal.draftId) ?? 0;
    if (message.id > latest) latestProposal.set(message.proposal.draftId, message.id);
  }
  for (const message of messages) {
    if (!message.proposal) continue;
    if (message.id < (latestProposal.get(message.proposal.draftId) ?? message.id)) {
      message.proposal = { ...message.proposal, state: "replaced", saved: null };
    }
    if (message.proposal.state !== "pending" && message.check) {
      message.check = { ...message.check, appliesTo: "original_suggestion" };
    }
  }
  const sourceRefsByMessage = messages.map((message) => {
    if (message.role !== "assistant") return [];
    const row = sourceRows.get(message.id);
    return messageSourceRefs(
      { role: message.role, source_refs: row?.source_refs, evidence_links: row?.evidence_links },
      groupId
    );
  });
  const sourceInfosByMessage = sourceRefsByMessage.map((entry) =>
    entry === null ? null : sourceRefsToRefInfos(entry)
  );
  const evidenceRefsByMessage = messages.map((message, index) => {
    if (message.role !== "assistant" || sourceInfosByMessage[index] === null) return [];
    const row = sourceRows.get(message.id);
    return messageEvidenceRefs({ evidence_refs: row?.evidence_refs });
  });
  const evidenceInfosByMessage = evidenceRefsByMessage.map((refs) =>
    refs.length === 0 ? [] : sourceRefsToRefInfos(refs)
  );

  const isKnownGroup = (info: RefInfo) =>
    info.kind === "group" && info.recordId !== null && knownMemberGroupIds?.has(info.recordId) === true;
  const unionMap = new Map<string, RefInfo>();
  const addInfo = (info: RefInfo) => {
    if (info.kind === "person" && info.recordId === viewerId) return;
    if (isKnownGroup(info)) return;
    unionMap.set(sourceRefKey({ ref: info.ref, groupId: info.groupId }), info);
  };
  for (const infos of sourceInfosByMessage) {
    for (const info of infos ?? []) {
      if (info.kind !== "person") addInfo(info);
    }
  }
  for (const infos of evidenceInfosByMessage) {
    for (const info of infos ?? []) addInfo(info);
  }
  const tentativeDeps = sourceRefsByMessage.map((refs) =>
    new Set((refs ?? []).map((source) => sourceRefKey(source)))
  );
  for (const info of collectDisplayEvidenceInfos(messages, tentativeDeps, viewerId, knownMemberGroupIds).values()) {
    addInfo(info);
  }

  return {
    messages,
    hasMore,
    sourceRefsByMessage,
    sourceInfosByMessage,
    evidenceRefsByMessage,
    evidenceInfosByMessage,
    unionInfos: [...unionMap.values()],
  };
}

async function finishConversationMessages(
  prepared: PreparedConversationPage,
  viewerId: number,
  accessible: ReadonlySet<string>,
  knownMemberGroupIds?: ReadonlySet<number>,
): Promise<{ messages: AiChatMessage[]; hasMore: boolean }> {
  const { messages, hasMore, sourceRefsByMessage, sourceInfosByMessage, evidenceRefsByMessage, evidenceInfosByMessage } = prepared;
  const isKnownGroup = (info: RefInfo) =>
    info.kind === "group" && info.recordId !== null && knownMemberGroupIds?.has(info.recordId) === true;
  const isAccessibleInfo = (info: RefInfo) =>
    isKnownGroup(info) || accessible.has(info.ref);
  const allowedByMessage = sourceInfosByMessage.map((infos) =>
    infos !== null && infos.every((info) => info.kind === "person" || isAccessibleInfo(info))
  );

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const sourceRefs = sourceRefsByMessage[index];
    const allowed = allowedByMessage[index];
    if (!allowed) {
      message.body = WITHHELD_DEBT_BODY;
      message.links = [];
      message.sourceRefs = [];
      message.check = null;
      message.event = null;
      message.proposal = null;
    } else {
      message.sourceRefs = sourceRefs ?? [];
    }
    const evidenceInfos = evidenceInfosByMessage[index];
    const readableRefs = allowed && evidenceInfos !== null
      ? evidenceRefsByMessage[index].filter((source) => {
        const parsed = parseRef(source.ref);
        if (!parsed) return false;
        if (parsed.kind === "group" && knownMemberGroupIds?.has(parsed.id) === true) return true;
        return accessible.has(source.ref);
      })
      : [];
    message.sourceCount = readableRefs.length;
    const contributors = sourceContributorKeys(message.check);
    message.contributorSourceCount = readableRefs.filter((source) => contributors.has(source.ref)).length;
    message.contextSourceCount = readableRefs.length - message.contributorSourceCount;
  }
  for (const message of messages) {
    if (message.check?.subjects && message.check.answer === undefined && message.check.explanation === undefined) {
      message.check.unchecked = true;
    }
  }
  filterDisplayLinks(messages);
  await recheckDisplayEvidence(messages, viewerId, accessible, knownMemberGroupIds);
  for (const message of messages) {
    if (message.check?.answer) {
      const visibleIds = new Set((message.check.subjects ?? []).map((subject) => subject.id));
      const body = renderStoredAnswer(message.check.answer, visibleIds);
      const coverage = message.check.coverageNote ?? "";
      message.body = coverage
        ? `${body.slice(0, Math.max(0, 4_000 - coverage.length))}${coverage}`
        : body.slice(0, 4_000);
    } else if (message.check?.explanation !== undefined) {
      const typedAmounts = message.check.draftAmount ? [message.check.draftAmount] : [];
      const composed = composeFactAnswer(
        message.check.explanation ?? "",
        message.check.subjects ?? [],
        "",
        typedAmounts,
        viewerId,
        message.check.receiptRead === true
      ).body;
      const coverage = message.check.coverageNote ?? "";
      message.body = coverage
        ? `${composed.slice(0, Math.max(0, 4_000 - coverage.length))}${coverage}`
        : composed.slice(0, 4_000);
    }
  }
  return { messages, hasMore };
}

export async function mapConversationMessages(
  rows: Awaited<ReturnType<typeof conversationMessagesQuery>>,
  groupId: number,
  viewerId: number,
  limit: number,
  knownMemberGroupIds?: ReadonlySet<number>,
): Promise<{ messages: AiChatMessage[]; hasMore: boolean }> {
  const prepared = prepareConversationMessages(rows, groupId, viewerId, limit, knownMemberGroupIds);
  const accessible = prepared.unionInfos.length > 0
    ? await accessibleRefs(prepared.unionInfos, viewerId)
    : new Set<string>();
  return finishConversationMessages(prepared, viewerId, accessible, knownMemberGroupIds);
}

export async function loadTurnResponse(
  conversationId: number,
  groupId: number,
  viewerId: number,
  limit = 50,
  knownMemberGroupIds: ReadonlySet<number> = new Set([groupId]),
): Promise<{ messages: AiChatMessage[]; hasMore: boolean; activeDraft: AiChatDraftResponse | null }> {
  const [messageRows, draftRows] = await sql.transaction((tx) => [
    conversationMessagesQuery(tx, conversationId, viewerId, limit),
    activeDraftQuery(tx, conversationId, viewerId),
  ], { readOnly: true });
  const prepared = prepareConversationMessages(messageRows, groupId, viewerId, limit, knownMemberGroupIds);
  const draftRow = draftRows[0] as AiChatDraftRow | undefined;
  const draftRefs = draftRow ? draftSourceRefs(draftRow, groupId) : null;
  const draftInfos = draftRefs ? sourceRefsToRefInfos(draftRefs) : null;
  const unionMap = new Map<string, RefInfo>(
    prepared.unionInfos.map((info) => [sourceRefKey({ ref: info.ref, groupId: info.groupId }), info])
  );
  for (const info of draftInfos ?? []) {
    if (info.kind === "person" && info.recordId === viewerId) continue;
    if (info.kind === "group" && info.recordId !== null && knownMemberGroupIds.has(info.recordId)) continue;
    unionMap.set(sourceRefKey({ ref: info.ref, groupId: info.groupId }), info);
  }
  const union = [...unionMap.values()];
  const accessible = union.length > 0
    ? await accessibleRefs(union, viewerId)
    : new Set<string>();
  const page = await finishConversationMessages(prepared, viewerId, accessible, knownMemberGroupIds);
  let activeDraft: AiChatDraftResponse | null = null;
  if (draftRow && draftInfos !== null) {
    const draftAllowed = draftInfos.every((info) =>
      (info.kind === "group" && info.recordId !== null && knownMemberGroupIds.has(info.recordId)) ||
      accessible.has(info.ref)
    );
    if (draftAllowed) activeDraft = draftResponse(draftRow, groupId);
  }
  return { messages: page.messages, hasMore: page.hasMore, activeDraft };
}

export type RouterWindowMessage = {
  role: "user" | "assistant";
  body: string;
  sourceRefs: SourceRef[];
  unverifiedFigures?: string[];
  ledgerFacts?: string[];
  ledgerExplanation?: string;
  event?: AiAppEvent;
  proposal?: NonNullable<ReturnType<typeof proposalHistoryNote>>;
  hasReceipt?: boolean;
};

export function routerWindowQuery(
  query: NeonQueryFunctionInTransaction<false, false>,
  conversationId: number,
  after: number,
  currentUserMessageId: number,
  limit: number,
  viewerId: number,
) {
  return query`
    SELECT m.role, m.body, m.status, m.id, m.source_refs, m.ledger_check, m.app_event, COALESCE(m.evidence_links, '[]'::jsonb) AS evidence_links,
      EXISTS (SELECT 1 FROM ai_chat_attachments a WHERE a.message_id = m.id) AS has_receipt,
      m.proposal_draft_id, (d.state) AS proposal_state, (d.draft_json) AS proposal_draft_json,
      (d.proposal) AS proposal_json, (d.confirmed_expense_id) AS proposal_expense_id,
      (d.receipt_message_id) AS proposal_receipt_message_id,
      CASE WHEN d.state = 'confirmed' AND d.confirmed_expense_id IS NOT NULL THEN (
        SELECT jsonb_build_object(
          'expenseId', e.id, 'groupId', e.group_id, 'title', e.title,
          'amountCents', e.amount_cents, 'currency', e.currency,
          'date', to_char(e.expense_date, 'YYYY-MM-DD'), 'payerName', p.display_name,
          'payerId', e.payer_id, 'splitMethod', e.split_method,
          'shares', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('userId', es.user_id, 'name', u.display_name, 'amountCents', es.share_cents) ORDER BY es.user_id)
            FROM expense_shares es JOIN users u ON u.id = es.user_id WHERE es.expense_id = e.id
          ), '[]'::jsonb)
        )
        FROM expenses e JOIN users p ON p.id = e.payer_id
        WHERE e.id = d.confirmed_expense_id
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewerId})
      ) END AS proposal_saved,
      CASE WHEN m.proposal_draft_id IS NULL THEN NULL ELSE EXISTS (
        SELECT 1 FROM ai_chat_messages later
        WHERE later.conversation_id = m.conversation_id
          AND later.proposal_draft_id = m.proposal_draft_id AND later.id > m.id
      ) END AS proposal_superseded
    FROM ai_chat_messages m
    LEFT JOIN ai_chat_drafts d ON d.id = m.proposal_draft_id
    WHERE m.conversation_id = ${conversationId} AND m.status = 'complete'
      AND m.id > ${after} AND m.id < ${currentUserMessageId}
    ORDER BY m.id DESC
    LIMIT ${limit}`;
}

function prepareRouterWindowRows(
  rows: Record<string, unknown>[],
  groupId: number,
  viewerId: number,
  knownMemberGroupIds?: ReadonlySet<number>,
) {
  const orderedRows = [...rows].reverse();
  const sourceRefsByRow = orderedRows.map((row) => messageSourceRefs(
    { role: row.role as "user" | "assistant", source_refs: row.source_refs, evidence_links: row.evidence_links },
    groupId
  ));
  const sourceInfosByRow = sourceRefsByRow.map((entry) =>
    entry === null ? null : sourceRefsToRefInfos(entry)
  );
  const checksByRow = orderedRows.map((row) => storedCheck(row.ledger_check));
  const subjectInfosByRow = orderedRows.map((row, index) => {
    const role = row.role as "user" | "assistant";
    if ((role === "assistant" && row.status === "mismatch") || sourceInfosByRow[index] === null) return [];
    return subjectRefs(checksByRow[index]?.subjects ?? []).map((entry) =>
      refInfo(entry.kind as RefKind, Number(entry.recordId), entry.label, entry.groupId)
    );
  });
  const isKnownGroup = (info: RefInfo) =>
    info.kind === "group" && info.recordId !== null && knownMemberGroupIds?.has(info.recordId) === true;
  const unionMap = new Map<string, RefInfo>();
  const addInfo = (info: RefInfo) => {
    if (info.kind === "person" && info.recordId === viewerId) return;
    if (isKnownGroup(info)) return;
    unionMap.set(sourceRefKey({ ref: info.ref, groupId: info.groupId }), info);
  };
  for (const infos of sourceInfosByRow) {
    for (const info of infos ?? []) addInfo(info);
  }
  for (const infos of subjectInfosByRow) {
    for (const info of infos) addInfo(info);
  }
  return { orderedRows, sourceRefsByRow, sourceInfosByRow, checksByRow, subjectInfosByRow, unionInfos: [...unionMap.values()] };
}

function finishRouterWindowRows(
  prepared: ReturnType<typeof prepareRouterWindowRows>,
  groupId: number,
  viewerId: number,
  accessible: ReadonlySet<string>,
  knownMemberGroupIds?: ReadonlySet<number>,
): RouterWindowMessage[] {
  const { orderedRows, sourceRefsByRow, sourceInfosByRow, checksByRow, subjectInfosByRow } = prepared;
  const isKnownGroup = (info: RefInfo) =>
    info.kind === "group" && info.recordId !== null && knownMemberGroupIds?.has(info.recordId) === true;
  const isAccessibleInfo = (info: RefInfo) =>
    isKnownGroup(info) || accessible.has(info.ref);
  const messages: RouterWindowMessage[] = [];
  for (let index = 0; index < orderedRows.length; index++) {
    const row = orderedRows[index];
    const role = row.role as "user" | "assistant";
    if (role === "assistant" && row.status === "mismatch") continue;
    const sourceRefs = sourceRefsByRow[index];
    const sourceInfos = sourceInfosByRow[index];
    if (sourceRefs === null || sourceInfos === null || !sourceInfos.every(isAccessibleInfo)) continue;
    const event = storedEvent(row.app_event, groupId);
    const proposal = proposalHistoryNote(proposalFromRow(row));
    const check = checksByRow[index];
    const subjectAccess = new Set<string>();
    for (const info of subjectInfosByRow[index]) {
      if (isAccessibleInfo(info)) subjectAccess.add(info.ref);
    }
    const visibleSubjects = check?.subjects
      ? filterSubjectsForAccess(check.subjects, subjectAccess)
      : [];
    const visibleSubjectIds = new Set(visibleSubjects.map((subject) => subject.id));
    const ledgerFacts = check?.answer
      ? check.answer.facts
        .filter((fact) => visibleSubjectIds.has(fact.subjectId))
        .map((fact) => fact.text)
        .filter((text) => text.trim().length > 0)
      : check?.explanation !== undefined && check.subjects?.length
        ? composeFactAnswer("", visibleSubjects, "", [], viewerId).body
          .split("\n")
          .filter((text) => text.trim().length > 0)
        : undefined;
    const noteText = check?.answer
      ? check.answer.note
      : check?.explanation !== undefined ? withoutFactMarkers(check.explanation) : "";
    const ledgerExplanation = check?.answer || check?.explanation !== undefined
      ? [
        noteText.trim(),
        check.hiddenCount && check.hiddenCount > 0 ? `${check.hiddenCount} fact${check.hiddenCount === 1 ? "" : "s"} hidden.` : "",
        (check.coverageNote ?? "").trim(),
      ].filter((text) => text.length > 0).join("\n")
      : undefined;
    messages.push({
      role,
      body: row.body as string,
      sourceRefs,
      ...(row.has_receipt === true ? { hasReceipt: true } : {}),
      ...(check?.unsupported?.length
        ? { unverifiedFigures: check.unsupported }
        : {}),
      ...(ledgerFacts?.length ? { ledgerFacts } : {}),
      ...(ledgerExplanation ? { ledgerExplanation } : {}),
      ...(event ? { event } : {}),
      ...(proposal ? { proposal } : {}),
    });
  }
  return messages;
}

export async function loadRouterWindow(
  conversationId: number,
  afterMessageId: number | null,
  currentUserMessageId: number,
  limit: number,
  viewerId: number,
  groupId: number,
  knownMemberGroupIds?: ReadonlySet<number>,
): Promise<RouterWindowMessage[]> {
  const after = afterMessageId ?? 0;
  const rows = await routerWindowQuery(sql, conversationId, after, currentUserMessageId, limit, viewerId);
  const prepared = prepareRouterWindowRows(rows as Record<string, unknown>[], groupId, viewerId, knownMemberGroupIds);
  const accessible = prepared.unionInfos.length > 0
    ? await accessibleRefs(prepared.unionInfos, viewerId)
    : new Set<string>();
  return finishRouterWindowRows(prepared, groupId, viewerId, accessible, knownMemberGroupIds);
}

export interface PreRouterState {
  compaction: CompactionResult;
  history: RouterWindowMessage[];
  activeDraft: AiChatDraftResponse | null;
}

export async function loadPreRouterState(args: {
  conversationId: number;
  currentUserMessageId: number;
  viewerId: number;
  groupId: number;
  groupName: string;
  members: AiChatGroupContext["members"];
}): Promise<PreRouterState> {
  const startedAt = Date.now();
  const config = compactionConfig();
  const fetchLimit = Math.max(MAX_HISTORY_MESSAGES, config.recentWindow);
  const [, compactionRows, uncompactedRows, windowRows, draftRows] = await sql.transaction((tx) => [
    ...compactionReadQueries(tx, args.conversationId, args.currentUserMessageId),
    routerWindowQuery(tx, args.conversationId, 0, args.currentUserMessageId, fetchLimit, args.viewerId),
    activeDraftQuery(tx, args.conversationId, args.viewerId),
  ]);

  const knownGroups = new Set([args.groupId]);
  const latestRow = compactionRows[0] as Record<string, unknown> | undefined;
  const latest = mapCompactionRow(latestRow);
  const latestInfos = latest ? sourceRefsToRefInfos(latest.sourceRefs) : null;

  const draftRow = draftRows[0] as AiChatDraftRow | undefined;
  const draftRefs = draftRow ? draftSourceRefs(draftRow, args.groupId) : null;
  const draftInfos = draftRefs ? sourceRefsToRefInfos(draftRefs) : null;

  const allWindowRows = windowRows as Record<string, unknown>[];
  const preparedAllWindow = prepareRouterWindowRows(allWindowRows, args.groupId, args.viewerId, knownGroups);

  const unionMap = new Map<string, RefInfo>(
    preparedAllWindow.unionInfos.map((info) => [sourceRefKey({ ref: info.ref, groupId: info.groupId }), info])
  );
  const addInfo = (info: RefInfo) => {
    if (info.kind === "person" && info.recordId === args.viewerId) return;
    if (info.kind === "group" && info.recordId !== null && knownGroups.has(info.recordId)) return;
    unionMap.set(sourceRefKey({ ref: info.ref, groupId: info.groupId }), info);
  };
  for (const info of latestInfos ?? []) addInfo(info);
  for (const info of draftInfos ?? []) addInfo(info);

  const union = [...unionMap.values()];
  const accessible = union.length > 0
    ? await accessibleRefs(union, args.viewerId)
    : new Set<string>();

  const isAccessibleInfo = (info: RefInfo) =>
    (info.kind === "group" && info.recordId !== null && knownGroups.has(info.recordId)) ||
    accessible.has(info.ref);

  const visibleLatest = latest && latestInfos !== null && latestInfos.every(isAccessibleInfo)
    ? latest
    : null;

  const compaction = await finishCompactionFromRows({
    conversationId: args.conversationId,
    viewerId: args.viewerId,
    groupId: args.groupId,
    members: args.members,
    startedAt,
    latestRow,
    latest,
    visibleLatest,
    messageRows: uncompactedRows as Record<string, unknown>[],
  });

  const throughMessageId = compaction.latest?.throughMessageId ?? null;
  const effectiveLimit = compaction.latest ? config.recentWindow : MAX_HISTORY_MESSAGES;
  const filteredWindowRows = allWindowRows
    .filter((row) => throughMessageId === null || Number(row.id) > throughMessageId)
    .slice(0, effectiveLimit);
  const preparedWindow = filteredWindowRows.length === allWindowRows.length
    ? preparedAllWindow
    : prepareRouterWindowRows(filteredWindowRows, args.groupId, args.viewerId, knownGroups);
  const history = finishRouterWindowRows(preparedWindow, args.groupId, args.viewerId, accessible, knownGroups);

  let activeDraft: AiChatDraftResponse | null = null;
  if (draftRow && draftInfos !== null && draftInfos.every(isAccessibleInfo)) {
    activeDraft = draftResponse(draftRow, args.groupId);
  }
  return { compaction, history, activeDraft };
}

export async function appendMessage(args: {
  conversationId: number;
  role: "user" | "assistant";
  body: string;
  clientRequestId?: string | null;
  status?: "complete" | "mismatch" | "error";
  routerMeta?: unknown;
  evidenceLinks?: DebtEvidenceLink[];
  sourceRefs?: SourceRef[] | null;
  ledgerCheck?: AiLedgerCheck | null;
  appEvent?: AiAppEvent | null;
  proposalDraftId?: number | null;
}): Promise<number> {
  const status = args.status ?? "complete";
  const meta = args.routerMeta === undefined ? null : JSON.stringify(args.routerMeta);
  const links = args.evidenceLinks === undefined || args.evidenceLinks.length === 0
    ? null
    : JSON.stringify(args.evidenceLinks);
  const sourceRefs = args.sourceRefs === undefined || args.sourceRefs === null
    ? null
    : JSON.stringify(mergeSourceRefs(args.sourceRefs));
  const ledgerCheck = args.ledgerCheck === undefined || args.ledgerCheck === null
    ? null
    : JSON.stringify(args.ledgerCheck);
  const appEvent = args.appEvent === undefined || args.appEvent === null
    ? null
    : JSON.stringify(args.appEvent);
  const proposalDraftId = args.proposalDraftId === undefined || args.proposalDraftId === null
    ? null
    : args.proposalDraftId;
  const rows = await sql`
    INSERT INTO ai_chat_messages (conversation_id, role, body, status, client_request_id, router_meta, evidence_links, source_refs, ledger_check, app_event, proposal_draft_id)
    VALUES (${args.conversationId}, ${args.role}, ${args.body}, ${status}, ${args.clientRequestId ?? null}::uuid, ${meta}::jsonb, ${links}::jsonb, ${sourceRefs}::jsonb, ${ledgerCheck}::jsonb, ${appEvent}::jsonb, ${proposalDraftId}::bigint)
    RETURNING id`;
  return Number(rows[0].id);
}

export const AI_CHAT_CLAIM_TTL_MS = 120_000;

export interface ClaimResult {
  id: number;
  claimed: boolean;
  requestState: "answered" | "running" | "unfinished";
  attemptToken: string | null;
  claimExpiresAt: string | null;
  retryAfterMs: number;
  body: string;
}

export async function claimUserMessage(args: {
  conversationId: number;
  body: string;
  clientRequestId: string;
  attemptToken: string;
  claimTtlMs?: number;
}): Promise<ClaimResult> {
  const ttl = args.claimTtlMs ?? AI_CHAT_CLAIM_TTL_MS;
  const rows = await sql`
    INSERT INTO ai_chat_messages (conversation_id, role, body, status, client_request_id, attempt_token, claim_expires_at)
    VALUES (${args.conversationId}, 'user', ${args.body}, 'complete', ${args.clientRequestId}::uuid,
      ${args.attemptToken}::uuid, now() + ${ttl} * interval '1 millisecond')
    ON CONFLICT (conversation_id, client_request_id) WHERE role = 'user' AND client_request_id IS NOT NULL
    DO UPDATE SET attempt_token = EXCLUDED.attempt_token, claim_expires_at = EXCLUDED.claim_expires_at
    WHERE (ai_chat_messages.claim_expires_at IS NULL OR ai_chat_messages.claim_expires_at <= now())
      AND NOT EXISTS (
        SELECT 1 FROM ai_chat_messages reply
        WHERE reply.conversation_id = ai_chat_messages.conversation_id
          AND reply.role = 'assistant'
          AND reply.client_request_id = ai_chat_messages.client_request_id
      )
    RETURNING id, body, attempt_token, claim_expires_at,
      to_char(claim_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS claim_expires`;
  if (rows[0]) {
    return {
      id: Number(rows[0].id),
      claimed: true,
      requestState: "running",
      attemptToken: rows[0].attempt_token === null ? args.attemptToken : String(rows[0].attempt_token),
      claimExpiresAt: rows[0].claim_expires === null ? null : String(rows[0].claim_expires),
      retryAfterMs: ttl,
      body: String(rows[0].body),
    };
  }
  const existing = await sql`
    SELECT m.id, m.body, m.attempt_token,
      to_char(m.claim_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS claim_expires,
      GREATEST(0, EXTRACT(EPOCH FROM (m.claim_expires_at - now())) * 1000)::int AS retry_after_ms,
      EXISTS (
        SELECT 1 FROM ai_chat_messages reply
        WHERE reply.conversation_id = m.conversation_id
          AND reply.role = 'assistant'
          AND reply.client_request_id = m.client_request_id
      ) AS answered
    FROM ai_chat_messages m
    WHERE m.conversation_id = ${args.conversationId} AND m.role = 'user' AND m.client_request_id = ${args.clientRequestId}::uuid
    ORDER BY m.id DESC LIMIT 1`;
  if (!existing[0]) throw new DomainError("That message could not be saved.", 409);
  const answered = existing[0].answered === true;
  const running = !answered && existing[0].retry_after_ms !== null &&
    Number(existing[0].retry_after_ms) > 0;
  return {
    id: Number(existing[0].id),
    claimed: false,
    requestState: answered ? "answered" : running ? "running" : "unfinished",
    attemptToken: existing[0].attempt_token === null ? null : String(existing[0].attempt_token),
    claimExpiresAt: existing[0].claim_expires === null ? null : String(existing[0].claim_expires),
    retryAfterMs: Math.max(0, Number(existing[0].retry_after_ms) || 0),
    body: String(existing[0].body),
  };
}

export interface StoredRequest {
  id: number;
  body: string;
  attachments: { filename: string; mime: string; sizeBytes: number; data: Buffer }[];
}

export async function loadStoredRequest(conversationId: number, clientRequestId: string): Promise<StoredRequest | null> {
  const rows = await sql`
    SELECT id, body FROM ai_chat_messages
    WHERE conversation_id = ${conversationId} AND role = 'user' AND client_request_id = ${clientRequestId}::uuid
    ORDER BY id LIMIT 1`;
  if (!rows[0]) return null;
  const id = Number(rows[0].id);
  const attachments = await sql`
    SELECT filename, mime, size_bytes, data FROM ai_chat_attachments
    WHERE message_id = ${id} ORDER BY id`;
  return {
    id,
    body: String(rows[0].body),
    attachments: (attachments ?? []).map((row) => ({
      filename: String(row.filename),
      mime: String(row.mime),
      sizeBytes: Number(row.size_bytes),
      data: row.data as Buffer,
    })),
  };
}

export function storedRequestMatches(
  stored: StoredRequest,
  body: string,
  attachments: { filename: string; mime: string; data: Buffer }[]
): boolean {
  if (stored.body !== body) return false;
  if (stored.attachments.length > attachments.length) return false;
  const remaining = [...attachments];
  for (const entry of stored.attachments) {
    const index = remaining.findIndex((incoming) =>
      entry.filename === incoming.filename && entry.mime === incoming.mime &&
      Buffer.from(entry.data).equals(Buffer.from(incoming.data))
    );
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}

export async function findClientRequestReply(conversationId: number, clientRequestId: string): Promise<number | null> {
  const rows = await sql`
    SELECT id FROM ai_chat_messages
    WHERE conversation_id = ${conversationId} AND role = 'assistant' AND client_request_id = ${clientRequestId}::uuid
    ORDER BY id DESC LIMIT 1`;
  return rows[0] ? Number(rows[0].id) : null;
}

export interface FinalizeReplyArgs {
  conversationId: number;
  userId: number;
  userMessageId: number;
  attemptToken: string | null;
  clientRequestId: string | null;
  body: string;
  status: "complete" | "mismatch" | "error";
  routerMeta?: unknown;
  evidenceLinks?: DebtEvidenceLink[];
  sourceRefs?: SourceRef[] | null;
  evidenceRefs?: SourceRef[] | null;
  ledgerCheck?: AiLedgerCheck | null;
  appEvent?: AiAppEvent | null;
  proposalDraftId?: number | null;
}

export interface FinalizeReplyResult {
  won: boolean;
  messageId: number | null;
  replyId: number | null;
}

export async function finalizeAssistantReply(args: FinalizeReplyArgs): Promise<FinalizeReplyResult> {
  const meta = args.routerMeta === undefined ? null : JSON.stringify(args.routerMeta);
  const links = args.evidenceLinks === undefined || args.evidenceLinks.length === 0 ? null : JSON.stringify(args.evidenceLinks);
  const sourceRefs = args.sourceRefs === undefined || args.sourceRefs === null ? null : JSON.stringify(mergeSourceRefs(args.sourceRefs));
  const evidenceRefs = args.evidenceRefs === undefined || args.evidenceRefs === null ? null : JSON.stringify(mergeSourceRefs(args.evidenceRefs));
  const ledgerCheck = args.ledgerCheck === undefined || args.ledgerCheck === null ? null : JSON.stringify(args.ledgerCheck);
  const appEvent = args.appEvent === undefined || args.appEvent === null ? null : JSON.stringify(args.appEvent);
  const proposalDraftId = args.proposalDraftId ?? null;
  const attemptToken = args.attemptToken === null ? null : args.attemptToken;
  const [, inserted, , , , , existing] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(174831, ${args.conversationId}::int)`,
    tx`
    INSERT INTO ai_chat_messages
      (conversation_id, role, body, status, client_request_id, router_meta, evidence_links, source_refs, evidence_refs, ledger_check, app_event, proposal_draft_id)
    SELECT ${args.conversationId}, 'assistant', ${args.body}, ${args.status}, ${args.clientRequestId}::uuid,
      ${meta}::jsonb, ${links}::jsonb, ${sourceRefs}::jsonb, ${evidenceRefs}::jsonb, ${ledgerCheck}::jsonb, ${appEvent}::jsonb, ${proposalDraftId}::bigint
    WHERE (${attemptToken}::uuid IS NULL OR EXISTS (
      SELECT 1 FROM ai_chat_messages u
      WHERE u.id = ${args.userMessageId} AND u.conversation_id = ${args.conversationId}
        AND u.role = 'user' AND u.attempt_token = ${attemptToken}::uuid
        AND u.claim_expires_at IS NOT NULL AND u.claim_expires_at > now()
    ))
    ON CONFLICT (conversation_id, client_request_id) WHERE role = 'assistant' AND client_request_id IS NOT NULL
    DO NOTHING
    RETURNING id`,
    tx`
    UPDATE ai_chat_drafts SET state = 'replaced', updated_at = now()
    WHERE conversation_id = ${args.conversationId} AND user_id = ${args.userId}
      AND ${proposalDraftId}::bigint IS NOT NULL
      AND state = 'draft' AND id <> COALESCE(${proposalDraftId}::bigint, -1)
      AND (${attemptToken}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM ai_chat_messages u WHERE u.id = ${args.userMessageId}
          AND u.attempt_token = ${attemptToken}::uuid
      ))
      AND EXISTS (
        SELECT 1 FROM ai_chat_messages m
        WHERE m.conversation_id = ${args.conversationId} AND m.role = 'assistant'
          AND m.client_request_id IS NOT DISTINCT FROM ${args.clientRequestId}::uuid
          AND m.xmin = pg_current_xact_id()::xid
      )`,
    tx`
    UPDATE ai_chat_drafts SET state = 'cancelled', updated_at = now()
    WHERE conversation_id = ${args.conversationId} AND user_id = ${args.userId}
      AND attempt_token IS NOT DISTINCT FROM ${attemptToken}::uuid AND state = 'staged'
      AND (${proposalDraftId}::bigint IS NULL OR id <> ${proposalDraftId}::bigint)
      AND EXISTS (
        SELECT 1 FROM ai_chat_messages m
        WHERE m.conversation_id = ${args.conversationId} AND m.role = 'assistant'
          AND m.client_request_id IS NOT DISTINCT FROM ${args.clientRequestId}::uuid
          AND m.xmin = pg_current_xact_id()::xid
      )`,
    tx`
    UPDATE ai_chat_drafts d
    SET state = 'draft', attempt_token = NULL, updated_at = now(),
      receipt_message_id = CASE WHEN EXISTS (
        SELECT 1 FROM ai_chat_attachments a WHERE a.message_id = ${args.userMessageId}
      ) THEN ${args.userMessageId}::bigint ELSE NULL END
    WHERE d.id = ${proposalDraftId}::bigint AND d.conversation_id = ${args.conversationId}
      AND d.user_id = ${args.userId} AND d.state = 'staged'
      AND d.attempt_token IS NOT DISTINCT FROM ${attemptToken}::uuid
      AND EXISTS (
        SELECT 1 FROM ai_chat_messages m
        WHERE m.conversation_id = ${args.conversationId} AND m.role = 'assistant'
          AND m.client_request_id IS NOT DISTINCT FROM ${args.clientRequestId}::uuid
          AND m.xmin = pg_current_xact_id()::xid
      )
    RETURNING d.id`,
    tx`
    UPDATE ai_chat_messages SET attempt_token = NULL, claim_expires_at = NULL
    WHERE id = ${args.userMessageId} AND role = 'user'
      AND (${attemptToken}::uuid IS NULL OR attempt_token = ${attemptToken}::uuid)
      AND EXISTS (
        SELECT 1 FROM ai_chat_messages m
        WHERE m.conversation_id = ${args.conversationId} AND m.role = 'assistant'
          AND m.client_request_id IS NOT DISTINCT FROM ${args.clientRequestId}::uuid
          AND m.xmin = pg_current_xact_id()::xid
      )
    RETURNING id`,
    tx`
    SELECT id FROM ai_chat_messages
    WHERE conversation_id = ${args.conversationId} AND role = 'assistant'
      AND client_request_id = ${args.clientRequestId}::uuid
    ORDER BY id DESC LIMIT 1`,
  ]);
  const insertedRow = inserted?.[0] as { id?: unknown } | undefined;
  const existingRow = existing?.[0] as { id?: unknown } | undefined;
  const messageId = insertedRow?.id === null || insertedRow?.id === undefined ? null : Number(insertedRow.id);
  const replyId = messageId ?? (existingRow?.id === null || existingRow?.id === undefined ? null : Number(existingRow.id));
  return { won: messageId !== null, messageId, replyId };
}

export interface StartUserTurnResult {
  conversationId: number;
  userMessageId: number;
  claimed: boolean;
  retryAfterMs: number;
  storedRequest: StoredRequest | null;
}

export async function startAiChatUserTurn(args: {
  groupId: number;
  userId: number;
  body: string;
  clientRequestId: string | null;
  attemptToken: string | null;
  receipts: { filename: string; mime: string; data: Buffer }[];
  claimTtlMs?: number;
}): Promise<StartUserTurnResult> {
  const ttl = args.claimTtlMs ?? AI_CHAT_CLAIM_TTL_MS;
  if (!args.clientRequestId) {
    const [convRows, inserted] = await sql.transaction((tx) => [
      tx`INSERT INTO ai_chat_conversations (group_id, user_id)
        VALUES (${args.groupId}, ${args.userId})
        ON CONFLICT (group_id, user_id) DO UPDATE SET updated_at = now()
        RETURNING id`,
      tx`INSERT INTO ai_chat_messages (conversation_id, role, body, status)
        SELECT c.id, 'user', ${args.body}, 'complete'
        FROM ai_chat_conversations c
        WHERE c.group_id = ${args.groupId} AND c.user_id = ${args.userId}
        RETURNING id`,
    ]);
    return {
      conversationId: Number(convRows[0].id),
      userMessageId: Number(inserted[0].id),
      claimed: true,
      retryAfterMs: ttl,
      storedRequest: null,
    };
  }

  const [convRows, existingRows, attachmentRows, insertedRows] = await sql.transaction((tx) => [
    tx`INSERT INTO ai_chat_conversations (group_id, user_id)
      VALUES (${args.groupId}, ${args.userId})
      ON CONFLICT (group_id, user_id) DO UPDATE SET updated_at = now()
      RETURNING id`,
    tx`SELECT m.id, m.body
      FROM ai_chat_messages m
      WHERE m.conversation_id = (
          SELECT c.id FROM ai_chat_conversations c WHERE c.group_id = ${args.groupId} AND c.user_id = ${args.userId}
        )
        AND m.role = 'user' AND m.client_request_id = ${args.clientRequestId}::uuid
      ORDER BY m.id LIMIT 1`,
    tx`SELECT a.filename, a.mime, a.size_bytes, a.data
      FROM ai_chat_attachments a
      WHERE a.message_id = (
        SELECT m.id FROM ai_chat_messages m
        WHERE m.conversation_id = (
            SELECT c.id FROM ai_chat_conversations c WHERE c.group_id = ${args.groupId} AND c.user_id = ${args.userId}
          )
          AND m.role = 'user' AND m.client_request_id = ${args.clientRequestId}::uuid
        ORDER BY m.id LIMIT 1
      )
      ORDER BY a.id`,
    tx`INSERT INTO ai_chat_messages (conversation_id, role, body, status, client_request_id, attempt_token, claim_expires_at)
      SELECT c.id, 'user', ${args.body}, 'complete', ${args.clientRequestId}::uuid,
        ${args.attemptToken}::uuid, now() + ${ttl} * interval '1 millisecond'
      FROM ai_chat_conversations c
      WHERE c.group_id = ${args.groupId} AND c.user_id = ${args.userId}
        AND NOT EXISTS (
          SELECT 1 FROM ai_chat_messages m
          WHERE m.conversation_id = c.id AND m.role = 'user' AND m.client_request_id = ${args.clientRequestId}::uuid
        )
      ON CONFLICT (conversation_id, client_request_id) WHERE role = 'user' AND client_request_id IS NOT NULL
      DO NOTHING
      RETURNING id`,
  ]);

  const conversationId = Number(convRows[0].id);
  if (existingRows.length === 0 && insertedRows[0]) {
    return {
      conversationId,
      userMessageId: Number(insertedRows[0].id),
      claimed: true,
      retryAfterMs: ttl,
      storedRequest: null,
    };
  }

  const storedRequest: StoredRequest | null = existingRows[0]
    ? {
      id: Number(existingRows[0].id),
      body: String(existingRows[0].body),
      attachments: (attachmentRows ?? []).map((row) => ({
        filename: String(row.filename),
        mime: String(row.mime),
        sizeBytes: Number(row.size_bytes),
        data: row.data as Buffer,
      })),
    }
    : await loadStoredRequest(conversationId, args.clientRequestId);

  if (storedRequest && !storedRequestMatches(storedRequest, args.body, args.receipts)) {
    throw new DomainError("This request was already sent with different content.", 409);
  }
  const claim = await claimUserMessage({
    conversationId,
    body: args.body,
    clientRequestId: args.clientRequestId,
    attemptToken: args.attemptToken!,
    claimTtlMs: ttl,
  });
  return {
    conversationId,
    userMessageId: claim.id,
    claimed: claim.claimed,
    retryAfterMs: claim.retryAfterMs,
    storedRequest,
  };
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

export async function insertChatAttachments(
  entries: {
    conversationId: number;
    messageId: number;
    groupId: number;
    userId: number;
    filename: string;
    mime: string;
    data: Buffer;
  }[]
): Promise<number[]> {
  if (entries.length === 0) return [];
  if (entries.length === 1) return [await insertChatAttachment(entries[0])];
  const results = await sql.transaction((tx) => entries.map((entry) => tx`
    INSERT INTO ai_chat_attachments (conversation_id, message_id, group_id, user_id, filename, mime, size_bytes, data)
    VALUES (${entry.conversationId}, ${entry.messageId}, ${entry.groupId}, ${entry.userId}, ${entry.filename}, ${entry.mime}, ${entry.data.length}, ${entry.data})
    RETURNING id`));
  return results.map((rows) => Number(rows[0].id));
}

export function activeDraftQuery(
  query: NeonQueryFunctionInTransaction<false, false>,
  conversationId: number,
  userId: number,
) {
  return query`
    SELECT id, group_id, state, draft_json, proposal, source_refs, attempt_token, receipt_message_id, confirm_request_id, confirmed_expense_id, created_at, updated_at,
      md5(draft_json::text) AS revision
    FROM ai_chat_drafts
    WHERE conversation_id = ${conversationId} AND user_id = ${userId} AND state = 'draft'
    ORDER BY id DESC
    LIMIT 1`;
}

export async function loadActiveDraft(
  conversationId: number,
  userId: number,
  groupId: number
): Promise<AiChatDraftResponse | null> {
  const rows = await activeDraftQuery(sql, conversationId, userId);
  return mapActiveDraft(rows, userId, groupId);
}

export async function mapActiveDraft(
  rows: Awaited<ReturnType<typeof activeDraftQuery>>,
  userId: number,
  groupId: number,
): Promise<AiChatDraftResponse | null> {
  if (rows.length === 0) return null;
  const row = rows[0] as AiChatDraftRow;
  const refs = draftSourceRefs(row, groupId);
  if (refs === null || !(await sourceRefsAccessible(refs, userId))) return null;
  return draftResponse(row, groupId);
}

export function draftResponse(row: AiChatDraftRow, groupId: number): AiChatDraftResponse {
  const coerced = coerceDraft(row.draft_json);
  const proposalCoerced = row.proposal === null || row.proposal === undefined
    ? null
    : coerceDraft(row.proposal);
  const proposal = proposalCoerced && proposalCoerced.ok ? proposalCoerced.draft : null;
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
    proposal,
    edited: coerced.ok && proposal !== null ? !draftContentEquals(coerced.draft, proposal) : false,
    sourceRefs: draftSourceRefs(row, groupId) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function saveActiveDraft(args: {
  conversationId: number;
  groupId: number;
  userId: number;
  draft: AiDraftInput;
  sourceRefs?: SourceRef[] | null;
  attemptToken?: string | null;
}): Promise<number> {
  const json = JSON.stringify(args.draft);
  const sourceRefs = args.sourceRefs === undefined || args.sourceRefs === null
    ? null
    : JSON.stringify(mergeSourceRefs(args.sourceRefs));
  const [, , , rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(174830, ${args.conversationId}::int)`,
    tx`
    UPDATE ai_chat_drafts
    SET state = 'replaced', updated_at = now()
    WHERE conversation_id = ${args.conversationId} AND group_id = ${args.groupId}
      AND user_id = ${args.userId} AND state = 'staged'
      AND attempt_token IS NOT DISTINCT FROM ${args.attemptToken ?? null}::uuid`,
    tx`
    UPDATE ai_chat_drafts d
    SET state = 'cancelled', updated_at = now()
    WHERE d.conversation_id = ${args.conversationId} AND d.group_id = ${args.groupId}
      AND d.user_id = ${args.userId} AND d.state = 'staged'
      AND (d.attempt_token IS NULL OR d.attempt_token IS DISTINCT FROM ${args.attemptToken ?? null}::uuid)
      AND NOT EXISTS (
        SELECT 1 FROM ai_chat_messages u
        WHERE u.conversation_id = d.conversation_id AND u.role = 'user'
          AND u.attempt_token = d.attempt_token
          AND u.claim_expires_at IS NOT NULL AND u.claim_expires_at > now()
      )`,
    tx`
    INSERT INTO ai_chat_drafts (conversation_id, group_id, user_id, state, draft_json, proposal, source_refs, attempt_token, replaced_draft_id)
    VALUES (${args.conversationId}, ${args.groupId}, ${args.userId}, 'staged', ${json}::jsonb, ${json}::jsonb, ${sourceRefs}::jsonb,
      ${args.attemptToken ?? null}::uuid, (
      SELECT id FROM ai_chat_drafts
      WHERE conversation_id = ${args.conversationId} AND group_id = ${args.groupId}
        AND user_id = ${args.userId} AND state = 'replaced' AND updated_at = now()
        AND attempt_token IS NOT DISTINCT FROM ${args.attemptToken ?? null}::uuid
      ORDER BY id DESC LIMIT 1
    ))
    RETURNING id`,
  ]);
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
    SELECT id, group_id, state, draft_json, proposal, source_refs, attempt_token, receipt_message_id, confirm_request_id, confirmed_expense_id, created_at, updated_at,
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
    RETURNING id, group_id, state, draft_json, proposal, source_refs, attempt_token, receipt_message_id, confirm_request_id, confirmed_expense_id, created_at, updated_at,
      md5(draft_json::text) AS revision`;
  if (rows.length === 0) {
    throw new DomainError("This preview changed in another tab. Reload it before saving.", 409);
  }
  return draftResponse(rows[0] as AiChatDraftRow, args.groupId);
}

export async function cancelActiveDraft(conversationId: number, userId: number): Promise<boolean> {
  const rows = await sql`
    UPDATE ai_chat_drafts
    SET state = 'cancelled', updated_at = now()
    WHERE conversation_id = ${conversationId} AND user_id = ${userId} AND state = 'draft'
    RETURNING id`;
  return rows.length > 0;
}

export async function cancelDraftById(draftId: number, conversationId: number, userId: number): Promise<boolean> {
  const [, cancelled] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(174830, ${conversationId}::int)`,
    tx`
    UPDATE ai_chat_drafts
    SET state = 'cancelled', updated_at = now()
    WHERE id = ${draftId} AND conversation_id = ${conversationId} AND user_id = ${userId} AND state = 'draft'
    RETURNING id`,
    tx`
    UPDATE ai_chat_drafts d
    SET state = 'draft', updated_at = now()
    WHERE d.state = 'replaced'
      AND d.conversation_id = ${conversationId} AND d.user_id = ${userId}
      AND d.id = (
        SELECT replaced_draft_id FROM ai_chat_drafts
        WHERE id = ${draftId} AND conversation_id = ${conversationId} AND user_id = ${userId}
          AND state = 'cancelled' AND updated_at = now()
      )
      AND NOT EXISTS (
        SELECT 1 FROM ai_chat_drafts active
        WHERE active.conversation_id = ${conversationId} AND active.user_id = ${userId} AND active.state = 'draft'
      )`,
  ]);
  return cancelled.length > 0;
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
  memberIds?: Set<number>;
}): Promise<ConfirmOutcome> {
  const memberIds = args.memberIds ?? await validateExpenseActors(args.groupId, args.user.id, {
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
      SELECT d.id, d.state, d.confirmed_expense_id, d.confirm_request_id, d.source_refs AS draft_source_refs, d.receipt_message_id,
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
      INSERT INTO ai_chat_messages (conversation_id, role, body, status, source_refs, app_event)
      SELECT ${args.conversationId}, 'assistant', ${confirmationBody}, 'complete', t.draft_source_refs,
        jsonb_build_object(
          'type', 'expense_confirmed',
          'expenseId', ne.id,
          'title', ${draft.title}::text,
          'amountCents', ${draft.amountCents}::bigint,
          'currency', ${draft.currency}::text,
          'date', ${draft.date}::date,
          'payerId', ${draft.payerId}::bigint,
          'receipt', CASE WHEN t.receipt_message_id IS NOT NULL
            THEN jsonb_build_object('location', 'private_chat', 'messageId', t.receipt_message_id)
            ELSE NULL END
        )
      FROM upd_draft u, target t, new_expense ne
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
      (SELECT confirmed_expense_id FROM target) AS existing_expense_id,
      (SELECT receipt_message_id FROM target) AS receipt_message_id`,
  ]);
  return interpretConfirmResult(rows[0] as ConfirmRow | undefined, args.confirmRequestId);
}

export interface AiMessageSourceItem {
  ref: string;
  kind: RefKind;
  label: string;
  date: string | null;
  amount?: string;
  currency?: string;
  href: string;
  contributes: boolean;
}

interface SourceDetail {
  label: string;
  date: string | null;
  amountCents?: number;
  currency?: string;
  counterpartyId?: number | null;
}

async function sourceDetails(refs: SourceRef[], timeZone: string): Promise<Map<string, SourceDetail>> {
  const details = new Map<string, SourceDetail>();
  const ids = (kind: RefKind) => refs
    .filter((ref) => parseRef(ref.ref)?.kind === kind)
    .map((ref) => Number(parseRef(ref.ref)!.id));
  type DetailRow = Record<string, unknown>;
  type Planned = {
    query: (tx: NeonQueryFunctionInTransaction<false, false>) => NeonQueryInTransaction;
    apply: (rows: DetailRow[]) => void;
  };
  const planned: Planned[] = [];
  const plan = (
    values: number[],
    query: (tx: NeonQueryFunctionInTransaction<false, false>) => NeonQueryInTransaction,
    apply: (rows: DetailRow[]) => void,
  ) => {
    if (values.length > 0) planned.push({ query, apply });
  };
  const expenseIds = ids("expense");
  plan(expenseIds, (tx) => tx`
      SELECT e.id, e.title, to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.amount_cents, e.currency
      FROM expenses e WHERE e.id = ANY(${expenseIds}::bigint[])`, (rows) => {
    for (const row of rows) {
      details.set(`expense:${Number(row.id)}`, {
        label: String(row.title), date: String(row.date), amountCents: Number(row.amount_cents), currency: String(row.currency),
      });
    }
  });
  const paymentIds = ids("payment");
  plan(paymentIds, (tx) => tx`
      SELECT s.id, s.payer_id, p.display_name AS payer_name, s.recipient_id, r.display_name AS recipient_name,
        to_char(s.settled_date, 'YYYY-MM-DD') AS date, s.amount_cents, s.currency
      FROM settlements s JOIN users p ON p.id = s.payer_id JOIN users r ON r.id = s.recipient_id
      WHERE s.id = ANY(${paymentIds}::bigint[])`, (rows) => {
    for (const row of rows) {
      details.set(`payment:${Number(row.id)}`, {
        label: `Payment from ${String(row.payer_name)} to ${String(row.recipient_name)}`,
        date: String(row.date),
        amountCents: Number(row.amount_cents),
        currency: String(row.currency),
      });
    }
  });
  const adjustmentIds = ids("adjustment");
  plan(adjustmentIds, (tx) => tx`
      SELECT go.id, go.title, go.created_at, go.amount_cents, g.currency
      FROM group_obligations go JOIN groups g ON g.id = go.group_id
      WHERE go.id = ANY(${adjustmentIds}::bigint[])`, (rows) => {
    for (const row of rows) {
      details.set(`adjustment:${Number(row.id)}`, {
        label: String(row.title), date: viewerDate(row.created_at, timeZone), amountCents: Number(row.amount_cents), currency: String(row.currency),
      });
    }
  });
  const groupIds = ids("group");
  plan(groupIds, (tx) => tx`SELECT id, name FROM groups WHERE id = ANY(${groupIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`group:${Number(row.id)}`, { label: String(row.name), date: null });
  });
  const personIds = ids("person");
  plan(personIds, (tx) => tx`SELECT id, display_name FROM users WHERE id = ANY(${personIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`person:${Number(row.id)}`, { label: String(row.display_name), date: null });
  });
  const messageIds = ids("message");
  plan(messageIds, (tx) => tx`
      SELECT m.id, left(m.body, 90) AS body, m.created_at
      FROM messages m WHERE m.id = ANY(${messageIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`message:${Number(row.id)}`, { label: String(row.body), date: viewerDate(row.created_at, timeZone) });
  });
  const commentIds = ids("comment");
  plan(commentIds, (tx) => tx`
      SELECT c.id, left(c.body, 90) AS body, c.created_at
      FROM expense_comments c WHERE c.id = ANY(${commentIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`comment:${Number(row.id)}`, { label: String(row.body), date: viewerDate(row.created_at, timeZone) });
  });
  const receiptIds = ids("receipt");
  plan(receiptIds, (tx) => tx`
      SELECT a.id, a.filename, a.created_at
      FROM attachments a WHERE a.id = ANY(${receiptIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`receipt:${Number(row.id)}`, { label: String(row.filename), date: viewerDate(row.created_at, timeZone) });
  });
  const recurringIds = ids("recurring");
  plan(recurringIds, (tx) => tx`
      SELECT r.id, r.title, to_char(r.next_date, 'YYYY-MM-DD') AS date, r.amount_cents, r.currency
      FROM recurring_expenses r WHERE r.id = ANY(${recurringIds}::bigint[])`, (rows) => {
    for (const row of rows) {
      details.set(`recurring:${Number(row.id)}`, {
        label: String(row.title), date: String(row.date), amountCents: Number(row.amount_cents), currency: String(row.currency),
      });
    }
  });
  const unitIds = ids("unit");
  plan(unitIds, (tx) => tx`SELECT id, name FROM group_units WHERE id = ANY(${unitIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`unit:${Number(row.id)}`, { label: String(row.name), date: null });
  });
  const activityIds = ids("activity");
  plan(activityIds, (tx) => tx`
      SELECT id, summary, created_at
      FROM activity WHERE id = ANY(${activityIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`activity:${Number(row.id)}`, { label: String(row.summary), date: viewerDate(row.created_at, timeZone) });
  });
  const notificationIds = ids("notification");
  plan(notificationIds, (tx) => tx`
      SELECT id, title, created_at
      FROM notifications WHERE id = ANY(${notificationIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`notification:${Number(row.id)}`, { label: String(row.title), date: viewerDate(row.created_at, timeZone) });
  });
  const nudgeIds = ids("nudge");
  plan(nudgeIds, (tx) => tx`
      SELECT id, note, created_at FROM nudges WHERE id = ANY(${nudgeIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`nudge:${Number(row.id)}`, { label: String(row.note || "Reminder"), date: viewerDate(row.created_at, timeZone) });
  });
  const requestIds = ids("friend_request");
  plan(requestIds, (tx) => tx`
      SELECT id, created_at FROM friend_requests WHERE id = ANY(${requestIds}::bigint[])`, (rows) => {
    for (const row of rows) details.set(`friend_request:${Number(row.id)}`, { label: "Friend request", date: viewerDate(row.created_at, timeZone) });
  });
  if (planned.length === 0) return details;
  const results = await sql.transaction((tx) => planned.map((entry) => entry.query(tx))) as DetailRow[][];
  results.forEach((rows, index) => planned[index].apply(rows));
  return details;
}

export interface MessageSourcesArgs {
  conversationId: number;
  groupId: number;
  viewerId: number;
  messageId: number;
  after: string | null;
  timeZone: string;
  knownMemberGroupIds?: ReadonlySet<number> | null;
}

type MessageSourcesPage = {
  total: number;
  contributorTotal: number;
  contextTotal: number;
  items: AiMessageSourceItem[];
  next: string | null;
};

async function buildMessageSources(
  row: Record<string, unknown> | undefined,
  args: MessageSourcesArgs,
): Promise<MessageSourcesPage> {
  if (!row || row.role !== "assistant") notFound("Message not found");
  const dependencyRefs = messageSourceRefs({
    role: "assistant",
    source_refs: row.source_refs,
    evidence_links: row.evidence_links,
  }, args.groupId);
  if (dependencyRefs === null) notFound("Message not found");
  const allowed = await sourceRefsBatchAccessible(
    [dependencyRefs],
    args.viewerId,
    args.knownMemberGroupIds ?? undefined,
  );
  if (!allowed[0]) notFound("Message not found");
  const evidenceRefs = messageEvidenceRefs({ evidence_refs: row.evidence_refs });
  const evidenceInfos = sourceRefsToRefInfos(evidenceRefs);
  const dependencyKeys = new Set(dependencyRefs.map(sourceRefKey));
  const evidenceIsDependencySubset = evidenceRefs.every((ref) => dependencyKeys.has(sourceRefKey(ref)));
  const readableEvidence = evidenceInfos === null || evidenceInfos.length === 0
    ? new Set<string>()
    : evidenceIsDependencySubset
      ? new Set(evidenceRefs.map((ref) => ref.ref))
      : await accessibleRefs(evidenceInfos, args.viewerId);
  const refs = evidenceRefs.filter((source) => readableEvidence.has(source.ref));
  const total = refs.length;
  const check = storedCheck(row.ledger_check);
  const contributors = sourceContributorKeys(check);
  const contributorTotal = refs.filter((source) => contributors.has(source.ref)).length;
  const contextTotal = total - contributorTotal;
  let start = 0;
  if (args.after) {
    const index = refs.findIndex((ref) => ref.ref === args.after);
    if (index < 0) badRequest("Unknown source cursor.");
    start = index + 1;
  }
  const page = refs.slice(start, start + 50);
  const details = await sourceDetails(page, args.timeZone);
  const items = page.map((source): AiMessageSourceItem => {
    const parsed = parseRef(source.ref)!;
    const detail = details.get(source.ref);
    return {
      ref: source.ref,
      kind: parsed.kind,
      label: detail?.label ?? source.ref,
      date: detail?.date ?? null,
      ...(detail?.amountCents !== undefined ? { amount: (detail.amountCents / 100).toFixed(2) } : {}),
      ...(detail?.currency ? { currency: detail.currency } : {}),
      href: refHrefWithPayment(parsed.kind, parsed.id, source.groupId, detail?.counterpartyId),
      contributes: contributors.has(source.ref),
    };
  });
  const next = start + page.length < total && page.length > 0 ? page[page.length - 1].ref : null;
  return { total, contributorTotal, contextTotal, items, next };
}

export async function loadMessageSources(args: MessageSourcesArgs): Promise<MessageSourcesPage> {
  const rows = await sql`
    SELECT id, role, source_refs, evidence_refs, ledger_check, COALESCE(evidence_links, '[]'::jsonb) AS evidence_links FROM ai_chat_messages
    WHERE id = ${args.messageId} AND conversation_id = ${args.conversationId}`;
  return buildMessageSources(rows[0], args);
}

export async function loadMessageSourcesForToken(args: {
  token: string;
  groupId: number;
  messageId: number;
  after: string | null;
  timeZone: string;
}): Promise<{ userId: number; group: AiChatGroup; sources: MessageSourcesPage }> {
  const viewer = sessionViewer(args.token);
  const [users, groups, conversations, messages] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL) AS is_active
      FROM groups g WHERE g.id = ${args.groupId}`,
    tx`SELECT id FROM ai_chat_conversations WHERE group_id = ${args.groupId} AND user_id = ${viewer}`,
    tx`SELECT m.id, m.role, m.source_refs, m.evidence_refs, m.ledger_check,
        COALESCE(m.evidence_links, '[]'::jsonb) AS evidence_links
      FROM ai_chat_messages m
      WHERE m.id = ${args.messageId}
        AND m.conversation_id = (
          SELECT c.id FROM ai_chat_conversations c WHERE c.group_id = ${args.groupId} AND c.user_id = ${viewer}
        )`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = assertAiChatAccess(groups[0] as AiChatAccessRow | undefined);
  if (!conversations[0]) notFound("Message not found");
  const sources = await buildMessageSources(messages[0] as Record<string, unknown> | undefined, {
    conversationId: Number(conversations[0].id),
    groupId: args.groupId,
    viewerId: Number(user.id),
    messageId: args.messageId,
    after: args.after,
    timeZone: args.timeZone,
    knownMemberGroupIds: new Set([args.groupId]),
  });
  return { userId: Number(user.id), group, sources };
}
