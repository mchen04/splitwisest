import { sql } from "./db";
import { notFound } from "./api";
import { groupBalances, type MemberBalance } from "./balances";
import { currencyStep } from "./currencies";
import { fmtMoney, simplifyDebts, type Transfer } from "./money";

export type AiActiveTopic = "expense_entry" | "debt_explanation" | "general";

export type DebtDirection = "viewer_owes_counterparty" | "counterparty_owes_viewer" | "settled";

export interface DebtEvidenceLink {
  kind: "expense" | "repayment" | "adjustment" | "balances";
  label: string;
  href: string;
  recordId: number | null;
}

export type DebtQueryIntent =
  | { kind: "none" }
  | { kind: "cross_group_denied"; requestedGroupHint: string | null }
  | { kind: "ambiguous_scope"; hint: string }
  | { kind: "debt_query"; targetUserId: number | null; ambiguousMemberIds: number[]; fromShorthand: boolean };

export interface DebtExpenseBreakdown {
  id: number;
  title: string;
  date: string;
  payerId: number;
  convertedCents: number;
  viewerShareCents: number;
  counterpartyShareCents: number;
  rounded: boolean;
}

export interface DebtSettlementBreakdown {
  id: number;
  payerId: number;
  recipientId: number;
  convertedCents: number;
  date: string;
}

export interface DebtAdjustmentBreakdown {
  id: number;
  title: string;
  kind: "one_to_one" | "other_member" | "multi_party";
  viewerCents: number;
  counterpartyCents: number;
}

export interface DebtExplanation {
  groupId: number;
  groupName: string;
  currency: string;
  viewerId: number;
  counterpartyId: number;
  counterpartyName: string;
  direction: DebtDirection;
  canonicalTransferCents: number;
  canonicalSignedCents: number;
  viewerGroupNetCents: number;
  counterpartyGroupNetCents: number;
  directBilateralNetCents: number;
  nettingDeltaCents: number;
  driftCents: number;
  incompleteAttribution: boolean;
  attributionDisclosures: string[];
  roundingNote: string | null;
  expenses: DebtExpenseBreakdown[];
  repayments: DebtSettlementBreakdown[];
  adjustments: DebtAdjustmentBreakdown[];
  links: DebtEvidenceLink[];
}

export interface MemberRef {
  id: number;
  displayName: string;
  username: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function mentions(haystack: string, needle: string): boolean {
  const trimmed = needle.trim().toLowerCase();
  if (!trimmed) return false;
  return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(trimmed)}($|[^a-z0-9_])`, "i").test(haystack);
}

export function matchMemberIds(text: string, members: MemberRef[], viewerId: number): number[] {
  const lower = text.toLowerCase();
  const ids = members
    .filter((member) => member.id !== viewerId)
    .filter((member) => mentions(lower, member.displayName) || mentions(lower, member.username))
    .map((member) => member.id);
  return [...new Set(ids)];
}

const CROSS_GROUP_PATTERNS = [
  /\b(all|any|every|other|another|different)\s+(of\s+my\s+)?groups?\b/i,
  /\bacross\s+(all\s+)?groups?\b/i,
  /\boutside\s+(of\s+)?(this|the|my)\s+group\b/i,
  /\boutside\s+[A-Za-z]/i,
  /\bin\s+another\s+group\b/i,
];

const DEBT_SIGNAL = /\b(owe|owes|owed)\b/i;
const BALANCE_SIGNAL = /\b(balance|balances|settle|settled|settlement)\b/i;
const QUESTION_SIGNAL = /\b(why|how|explain|tell|break|show|what|detail|breakdown|much)\b/i;
const ENTRY_SIGNAL = /\b(paid|pay|split|add|record|log|expense|receipt|spent)\b/i;
const MONEY_AMOUNT = /(?:[$€£¥₹]\s?\d|\b\d+\.\d{1,2}\b|\b\d+(?:[.,]\d{1,2})?\s?(?:dollars?|euros?|pounds?|yen|won|usd|eur|gbp|jpy|krw)\b)/i;
const SHORTHAND_PATTERNS = [
  /^why\b/i,
  /^and\b/i,
  /^what about\b/i,
  /^break (that|this|it) down\b/i,
  /^show me the (expenses|expense|charges)\b/i,
  /^how much( now| then| total| again)?\??$/i,
];

function looksLikeExpenseReport(text: string): boolean {
  if (QUESTION_SIGNAL.test(text)) return false;
  return ENTRY_SIGNAL.test(text) || MONEY_AMOUNT.test(text);
}

export function hasDebtSignal(text: string): boolean {
  if (DEBT_SIGNAL.test(text)) return true;
  return BALANCE_SIGNAL.test(text) && QUESTION_SIGNAL.test(text);
}

export function inferTopic(text: string): AiActiveTopic {
  if (hasDebtSignal(text) && !looksLikeExpenseReport(text)) return "debt_explanation";
  if (ENTRY_SIGNAL.test(text) || MONEY_AMOUNT.test(text)) return "expense_entry";
  return "general";
}

export function resolveDebtContext(args: {
  userBodies: string[];
  members: MemberRef[];
  viewerId: number;
  fallbackTopic: AiActiveTopic | null;
  fallbackCounterpartyUserId: number | null;
}): { lastTopic: AiActiveTopic | null; lastCounterpartyUserId: number | null } {
  const lastTopic = args.userBodies.map((body) => inferTopic(body)).find((topic) => topic !== "general") ??
    args.fallbackTopic;
  for (const body of args.userBodies) {
    const matched = matchMemberIds(body, args.members, args.viewerId);
    if (matched.length === 1) return { lastTopic, lastCounterpartyUserId: matched[0] };
    if (matched.length > 1) return { lastTopic, lastCounterpartyUserId: null };
  }
  const memberIds = new Set(args.members.map((member) => member.id));
  const fallback = args.fallbackCounterpartyUserId;
  return { lastTopic, lastCounterpartyUserId: fallback !== null && memberIds.has(fallback) ? fallback : null };
}

function isShorthand(text: string): boolean {
  const trimmed = text.trim();
  return SHORTHAND_PATTERNS.some((pattern) => pattern.test(trimmed));
}

const NON_GROUP_HINTS = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "january", "february", "march", "april", "may", "june", "july", "august", "september",
  "october", "november", "december",
  "me", "you", "us", "them", "him", "her", "it", "this", "that", "these", "those",
  "today", "yesterday", "tomorrow", "tonight", "the", "my", "our", "their", "his",
  "money", "cash", "lunch", "dinner", "breakfast", "coffee", "rent", "taxi", "uber",
]);

const HINT_NAME = "[A-Z][\\w'&-]*(?:\\s+[A-Z][\\w'&-]*){0,2}";
const GROUP_HINT_PATTERNS = [
  new RegExp(`\\b(?:in|from)\\s+(${HINT_NAME})\\s+group\\b`),
  new RegExp(`\\bgroup\\s+(${HINT_NAME})\\b`),
  new RegExp(`\\b(${HINT_NAME})\\s+group\\b`),
  new RegExp(`\\boutside\\s+(?:of\\s+)?(${HINT_NAME})\\b`),
  new RegExp(`\\bin\\s+(${HINT_NAME})\\b`),
];
const FROM_HINT_PATTERN = new RegExp(`\\bfrom\\s+(${HINT_NAME})\\b`);

function normalizedName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[’']s\b/g, "")
    .replace(/[^a-z0-9\s&-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function groupHint(text: string): string | null {
  for (const pattern of GROUP_HINT_PATTERNS) {
    const match = text.match(pattern);
    if (match) return match[1].trim();
  }
  return null;
}

function fromHint(text: string): string | null {
  const match = text.match(FROM_HINT_PATTERN);
  return match ? match[1].trim() : null;
}

function isExcludedHint(hint: string, groupName: string, members: MemberRef[]): boolean {
  const normalized = normalizedName(hint);
  if (!normalized) return true;
  if (NON_GROUP_HINTS.has(normalized)) return true;
  if (normalized === normalizedName(groupName)) return true;
  return members.some((member) =>
    normalized === normalizedName(member.displayName) || normalized === normalizedName(member.username)
  );
}

export function classifyDebtIntent(args: {
  text: string;
  viewerId: number;
  groupName: string;
  members: MemberRef[];
  lastTopic: AiActiveTopic | null;
  lastCounterpartyUserId: number | null;
  hasReceiptImages: boolean;
}): DebtQueryIntent {
  const text = args.text.trim();
  if (!text || args.hasReceiptImages) return { kind: "none" };
  const hint = groupHint(text);
  const mentionsOtherGroup = hint !== null && !isExcludedHint(hint, args.groupName, args.members);
  const crossGroup = CROSS_GROUP_PATTERNS.some((pattern) => pattern.test(text)) || mentionsOtherGroup;
  if (crossGroup && ((hasDebtSignal(text) && !looksLikeExpenseReport(text)) || /\bgroup/.test(text.toLowerCase()))) {
    return { kind: "cross_group_denied", requestedGroupHint: hint };
  }
  const fromName = hint === null ? fromHint(text) : null;
  if (
    fromName !== null && !isExcludedHint(fromName, args.groupName, args.members) &&
    !mentions(text.toLowerCase(), args.groupName) && hasDebtSignal(text) && !looksLikeExpenseReport(text)
  ) {
    return { kind: "ambiguous_scope", hint: fromName };
  }
  const shorthand = args.lastTopic === "debt_explanation" && isShorthand(text);
  const debtSignal = hasDebtSignal(text);
  if (!debtSignal && !shorthand) return { kind: "none" };
  if (looksLikeExpenseReport(text)) return { kind: "none" };
  const matched = matchMemberIds(text, args.members, args.viewerId);
  if (matched.length > 1) {
    return { kind: "debt_query", targetUserId: null, ambiguousMemberIds: matched, fromShorthand: false };
  }
  if (matched.length === 1) {
    return { kind: "debt_query", targetUserId: matched[0], ambiguousMemberIds: [], fromShorthand: shorthand };
  }
  const memberIds = new Set(args.members.map((member) => member.id));
  if (shorthand && args.lastCounterpartyUserId !== null && memberIds.has(args.lastCounterpartyUserId)) {
    return { kind: "debt_query", targetUserId: args.lastCounterpartyUserId, ambiguousMemberIds: [], fromShorthand: true };
  }
  return { kind: "debt_query", targetUserId: null, ambiguousMemberIds: [], fromShorthand: shorthand };
}

export interface ConvertedShare {
  cents: number;
  rounded: boolean;
}

export function convertExpenseShares(args: {
  amountCents: number;
  convertedCents: number;
  currency: string;
  shares: { userId: number; shareCents: number }[];
}): Map<number, ConvertedShare> {
  const step = currencyStep(args.currency);
  if (args.convertedCents === args.amountCents && step === 1) {
    return new Map(args.shares.map((share) => [share.userId, { cents: share.shareCents, rounded: false }]));
  }
  if (args.amountCents <= 0 || args.convertedCents <= 0) {
    return new Map(args.shares.map((share) => [share.userId, { cents: 0, rounded: false }]));
  }
  const denominator = BigInt(args.amountCents) * BigInt(step);
  const expConverted = BigInt(args.convertedCents) / BigInt(step);
  const rows = args.shares.map((share) => {
    const numerator = BigInt(share.shareCents) * BigInt(args.convertedCents);
    return { userId: share.userId, floor: numerator / denominator, frac: numerator % denominator };
  });
  let leftover = expConverted - rows.reduce((sum, row) => sum + row.floor, BigInt(0));
  const ranked = [...rows].sort((left, right) =>
    left.frac > right.frac ? -1 : left.frac < right.frac ? 1 : left.userId - right.userId
  );
  const bonus = new Map<number, number>();
  for (const row of ranked) {
    bonus.set(row.userId, leftover > BigInt(0) ? 1 : 0);
    if (leftover > BigInt(0)) leftover -= BigInt(1);
  }
  const out = new Map<number, ConvertedShare>();
  for (const row of rows) {
    const extra = bonus.get(row.userId) ?? 0;
    out.set(row.userId, {
      cents: Number((row.floor + BigInt(extra)) * BigInt(step)),
      rounded: row.frac !== BigInt(0) || extra > 0,
    });
  }
  return out;
}

interface ExpenseShareRow {
  id: number | string;
  title: string;
  amount_cents: number | string;
  converted_cents: number | string;
  currency: string;
  expense_date: string;
  payer_id: number | string;
  split_method: string;
  user_id: number | string;
  share_cents: number | string;
}

function displayNameFor(balances: MemberBalance[], userId: number): string {
  return balances.find((balance) => balance.userId === userId)?.displayName ?? `Member ${userId}`;
}

export async function computeCanonicalDebtExplanation(args: {
  groupId: number;
  groupName: string;
  currency: string;
  viewerId: number;
  counterpartyId: number;
}): Promise<DebtExplanation> {
  const balances = await groupBalances(args.groupId);
  const viewer = balances.find((balance) => balance.userId === args.viewerId);
  const counterparty = balances.find((balance) => balance.userId === args.counterpartyId);
  if (!viewer || !counterparty) notFound("Member not found");

  const transfers: Transfer[] = simplifyDebts(new Map(balances.map((balance) => [balance.userId, balance.netCents])));
  const transfer = transfers.find((candidate) =>
    (candidate.from === args.viewerId && candidate.to === args.counterpartyId) ||
    (candidate.from === args.counterpartyId && candidate.to === args.viewerId)
  ) ?? null;
  const direction: DebtDirection = transfer === null
    ? "settled"
    : transfer.from === args.viewerId ? "viewer_owes_counterparty" : "counterparty_owes_viewer";
  const canonicalTransferCents = transfer?.amountCents ?? 0;
  const canonicalSignedCents = direction === "viewer_owes_counterparty"
    ? -canonicalTransferCents
    : direction === "counterparty_owes_viewer" ? canonicalTransferCents : 0;

  const expenseRows = await sql`
    SELECT e.id, e.title, e.amount_cents, e.converted_cents, e.currency,
      to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date, e.payer_id, e.split_method,
      es.user_id, es.share_cents
    FROM expenses e
    JOIN expense_shares es ON es.expense_id = e.id
    WHERE e.group_id = ${args.groupId} AND e.unit_id IS NULL
      AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${args.viewerId}
      )
      AND (
        (e.payer_id = ${args.viewerId} AND EXISTS (
          SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.user_id = ${args.counterpartyId}
        ))
        OR (e.payer_id = ${args.counterpartyId} AND EXISTS (
          SELECT 1 FROM expense_shares s WHERE s.expense_id = e.id AND s.user_id = ${args.viewerId}
        ))
      )
    ORDER BY e.expense_date, e.id, es.user_id`;
  const grouped = new Map<number, {
    id: number;
    title: string;
    amountCents: number;
    convertedCents: number;
    currency: string;
    date: string;
    payerId: number;
    splitMethod: string;
    shares: { userId: number; shareCents: number }[];
  }>();
  for (const raw of expenseRows as ExpenseShareRow[]) {
    const id = Number(raw.id);
    const entry = grouped.get(id) ?? {
      id,
      title: raw.title,
      amountCents: Number(raw.amount_cents),
      convertedCents: Number(raw.converted_cents),
      currency: raw.currency,
      date: raw.expense_date,
      payerId: Number(raw.payer_id),
      splitMethod: raw.split_method,
      shares: [],
    };
    entry.shares.push({ userId: Number(raw.user_id), shareCents: Number(raw.share_cents) });
    grouped.set(id, entry);
  }
  const expenseBreakdown: DebtExpenseBreakdown[] = [];
  let bilateralExpenseNetCents = 0;
  for (const entry of grouped.values()) {
    const converted = convertExpenseShares({
      amountCents: entry.amountCents,
      convertedCents: entry.convertedCents,
      currency: entry.currency,
      shares: entry.shares,
    });
    const viewerShare = converted.get(args.viewerId)?.cents ?? 0;
    const counterpartyShare = converted.get(args.counterpartyId)?.cents ?? 0;
    const convertedRounded = [...converted.values()].some((share) => share.rounded);
    const equalSplitRounded = entry.splitMethod === "equal" && entry.shares.length > 1 &&
      new Set(entry.shares.map((share) => share.shareCents)).size > 1;
    const rounded = convertedRounded || equalSplitRounded;
    expenseBreakdown.push({
      id: entry.id,
      title: entry.title,
      date: entry.date,
      payerId: entry.payerId,
      convertedCents: entry.convertedCents,
      viewerShareCents: viewerShare,
      counterpartyShareCents: counterpartyShare,
      rounded,
    });
    bilateralExpenseNetCents += entry.payerId === args.viewerId ? counterpartyShare : -viewerShare;
  }

  const settlementRows = await sql`
    SELECT id, payer_id, recipient_id, converted_cents, to_char(settled_date, 'YYYY-MM-DD') AS settled_date
    FROM settlements
    WHERE group_id = ${args.groupId} AND unit_id IS NULL
      AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = settlements.group_id AND gm.user_id = ${args.viewerId}
      )
      AND (
        (payer_id = ${args.viewerId} AND recipient_id = ${args.counterpartyId})
        OR (payer_id = ${args.counterpartyId} AND recipient_id = ${args.viewerId})
      )
    ORDER BY settled_date, id`;
  const repayments: DebtSettlementBreakdown[] = [];
  let settlementNetCents = 0;
  for (const raw of settlementRows) {
    const payerId = Number(raw.payer_id);
    const convertedCents = Number(raw.converted_cents);
    repayments.push({
      id: Number(raw.id),
      payerId,
      recipientId: Number(raw.recipient_id),
      convertedCents,
      date: raw.settled_date as string,
    });
    settlementNetCents += payerId === args.viewerId ? convertedCents : -convertedCents;
  }

  const adjustmentRows = await sql`
    SELECT go.id, go.title, goa.side, goa.user_id, goa.share_cents
    FROM group_obligations go
    JOIN group_obligation_allocations goa ON goa.obligation_id = go.id
    WHERE go.group_id = ${args.groupId}
      AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${args.viewerId}
      )
      AND EXISTS (
        SELECT 1 FROM group_obligation_allocations involved
        WHERE involved.obligation_id = go.id AND involved.user_id IN (${args.viewerId}, ${args.counterpartyId})
      )
    ORDER BY go.id, goa.side, goa.user_id`;
  const adjustmentGroups = new Map<number, {
    id: number;
    title: string;
    owes: number[];
    receives: number[];
    viewerCents: number;
    counterpartyCents: number;
  }>();
  for (const raw of adjustmentRows) {
    const id = Number(raw.id);
    const entry = adjustmentGroups.get(id) ?? {
      id,
      title: raw.title as string,
      owes: [],
      receives: [],
      viewerCents: 0,
      counterpartyCents: 0,
    };
    const userId = Number(raw.user_id);
    const cents = Number(raw.share_cents);
    if (raw.side === "owes") entry.owes.push(userId);
    else entry.receives.push(userId);
    if (userId === args.viewerId) entry.viewerCents += raw.side === "owes" ? -cents : cents;
    if (userId === args.counterpartyId) entry.counterpartyCents += raw.side === "owes" ? -cents : cents;
    adjustmentGroups.set(id, entry);
  }
  const adjustments: DebtAdjustmentBreakdown[] = [];
  for (const entry of adjustmentGroups.values()) {
    const participants = new Set([...entry.owes, ...entry.receives]);
    const oneToOne = entry.owes.length === 1 && entry.receives.length === 1 &&
      participants.size === 2 && participants.has(args.viewerId) && participants.has(args.counterpartyId);
    adjustments.push({
      id: entry.id,
      title: entry.title,
      kind: oneToOne ? "one_to_one" : participants.size > 2 ? "multi_party" : "other_member",
      viewerCents: entry.viewerCents,
      counterpartyCents: entry.counterpartyCents,
    });
  }

  const oneToOneAdjustmentNetCents = adjustments
    .filter((adjustment) => adjustment.kind === "one_to_one")
    .reduce((sum, adjustment) => sum + adjustment.viewerCents, 0);
  const directBilateralNetCents = bilateralExpenseNetCents + settlementNetCents + oneToOneAdjustmentNetCents;
  const nettingDeltaCents = canonicalSignedCents - directBilateralNetCents;
  const driftCents = balances.reduce((sum, balance) => sum + balance.netCents, 0);
  const multiPartyAdjustments = adjustments.filter((adjustment) => adjustment.kind === "multi_party");
  const otherMemberAdjustments = adjustments.filter((adjustment) => adjustment.kind === "other_member");
  const roundingExpenses = expenseBreakdown.filter((expense) => expense.rounded);

  const attributionDisclosures: string[] = [];
  if (nettingDeltaCents !== 0 || multiPartyAdjustments.length > 0 || otherMemberAdjustments.length > 0) {
    attributionDisclosures.push(
      `Balances in ${args.groupName} are simplified across all members, so this total also reflects other members' expenses and repayments.`
    );
  }
  if (driftCents !== 0) {
    attributionDisclosures.push(
      `The ${args.groupName} ledger had a rounding drift of ${fmtMoney(Math.abs(driftCents), args.currency)} assigned to one member's balance.`
    );
  }
  if (multiPartyAdjustments.length > 0) {
    attributionDisclosures.push("Group-level adjustments involving more than two members affect this balance.");
  }
  if (otherMemberAdjustments.length > 0) {
    attributionDisclosures.push("Group adjustments involving another member affect this balance.");
  }
  if (roundingExpenses.length > 0) {
    attributionDisclosures.push(
      "Shared expenses with remainders assign the leftover cents by largest remainder, so a share can differ by a cent from an unrounded split."
    );
  }
  attributionDisclosures.push(`Only ${args.groupName}'s ledger is included; balances in other groups are never read.`);

  const roundingNote = roundingExpenses.length > 0
    ? `Remainders were assigned on: ${roundingExpenses.map((expense) => expense.title).join(", ")}.`
    : null;

  const balancesHref = `/groups/${args.groupId}?tab=balances`;
  const links: DebtEvidenceLink[] = [];
  const addLink = (link: DebtEvidenceLink) => {
    if (links.some((existing) =>
      existing.kind === link.kind && existing.href === link.href && existing.label === link.label &&
      existing.recordId === link.recordId
    )) return;
    links.push(link);
  };
  for (const expense of expenseBreakdown) {
    addLink({
      kind: "expense",
      label: `${expense.title} (${expense.date})`,
      href: `/groups/${args.groupId}?expense=${expense.id}`,
      recordId: expense.id,
    });
  }
  for (const repayment of repayments) {
    addLink({
      kind: "repayment",
      label: `Repayment (${repayment.date})`,
      href: `/groups/${args.groupId}?tab=balances&payment=${repayment.id}`,
      recordId: repayment.id,
    });
  }
  for (const adjustment of adjustments) {
    addLink({
      kind: "adjustment",
      label: `Adjustment: ${adjustment.title}`,
      href: `/groups/${args.groupId}?tab=balances&adjustment=${adjustment.id}`,
      recordId: adjustment.id,
    });
  }
  addLink({ kind: "balances", label: "Group balances", href: balancesHref, recordId: null });

  return {
    groupId: args.groupId,
    groupName: args.groupName,
    currency: args.currency,
    viewerId: args.viewerId,
    counterpartyId: args.counterpartyId,
    counterpartyName: counterparty.displayName,
    direction,
    canonicalTransferCents,
    canonicalSignedCents,
    viewerGroupNetCents: viewer.netCents,
    counterpartyGroupNetCents: counterparty.netCents,
    directBilateralNetCents,
    nettingDeltaCents,
    driftCents,
    incompleteAttribution: nettingDeltaCents !== 0 || driftCents !== 0 ||
      multiPartyAdjustments.length > 0 || otherMemberAdjustments.length > 0,
    attributionDisclosures,
    roundingNote,
    expenses: expenseBreakdown,
    repayments,
    adjustments,
    links,
  };
}

export function formatCanonicalDebtExplanation(explanation: DebtExplanation): string {
  const money = (cents: number) => fmtMoney(cents, explanation.currency);
  const names = new Map<number, string>([[explanation.viewerId, "you"], [explanation.counterpartyId, explanation.counterpartyName]]);
  const nameFor = (userId: number) => names.get(userId) ?? displayNameFor([], userId);
  const lines: string[] = [];
  if (explanation.direction === "viewer_owes_counterparty") {
    lines.push(`You owe ${explanation.counterpartyName} ${money(explanation.canonicalTransferCents)} in ${explanation.groupName}.`);
  } else if (explanation.direction === "counterparty_owes_viewer") {
    lines.push(`${explanation.counterpartyName} owes you ${money(explanation.canonicalTransferCents)} in ${explanation.groupName}.`);
  } else {
    lines.push(`You and ${explanation.counterpartyName} are settled up in ${explanation.groupName}.`);
  }
  if (explanation.expenses.length > 0) {
    lines.push("Direct expenses:");
    for (const expense of explanation.expenses.slice(0, 8)) {
      lines.push(
        `- ${expense.title} (${expense.date}): ${nameFor(expense.payerId)} paid ${money(expense.convertedCents)}; your share ${money(expense.viewerShareCents)}, ${explanation.counterpartyName}'s share ${money(expense.counterpartyShareCents)}.`
      );
    }
    if (explanation.expenses.length > 8) {
      lines.push(`- ${explanation.expenses.length - 8} more direct expenses in the group ledger.`);
    }
  }
  if (explanation.repayments.length > 0) {
    lines.push("Repayments:");
    for (const repayment of explanation.repayments) {
      lines.push(`- ${nameFor(repayment.payerId)} paid ${nameFor(repayment.recipientId)} ${money(repayment.convertedCents)} on ${repayment.date}.`);
    }
  }
  if (explanation.adjustments.length > 0) {
    lines.push("Group adjustments:");
    for (const adjustment of explanation.adjustments) {
      if (adjustment.kind === "one_to_one" && adjustment.viewerCents !== 0) {
        const amount = money(Math.abs(adjustment.viewerCents));
        const direction = adjustment.viewerCents < 0
          ? `you owed ${explanation.counterpartyName} ${amount}`
          : `${explanation.counterpartyName} owed you ${amount}`;
        lines.push(`- ${adjustment.title} (between you two): ${direction}.`);
      } else if (adjustment.kind === "one_to_one") {
        lines.push(`- ${adjustment.title} (between you two).`);
      } else if (adjustment.kind === "other_member") {
        lines.push(`- ${adjustment.title} (with another member).`);
      } else {
        lines.push(`- ${adjustment.title} (across the group).`);
      }
    }
  }
  if (explanation.roundingNote) lines.push(explanation.roundingNote);
  const scopeNote = `Only ${explanation.groupName}'s ledger is included; balances in other groups are never read.`;
  const disclosures = explanation.attributionDisclosures.includes(scopeNote)
    ? explanation.attributionDisclosures
    : [...explanation.attributionDisclosures, scopeNote];
  lines.push(...disclosures);
  return lines.join("\n");
}
