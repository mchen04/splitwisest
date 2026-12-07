import { sql } from "./db";
import { notFound } from "./api";
import { groupBalances, type MemberBalance } from "./balances";
import { currencyStep } from "./currencies";
import { fmtMoney, simplifyDebts, type Transfer } from "./money";

export type AiActiveTopic = "expense_entry" | "debt_explanation" | "general";

export type DebtDirection = "viewer_owes_counterparty" | "counterparty_owes_viewer" | "settled";

export interface DebtEvidenceLink {
  kind: "expense" | "payment" | "repayment" | "adjustment" | "balances" | "group" | "person" |
    "message" | "recurring" | "unit" | "comment" | "receipt" | "activity" | "notification" | "nudge" |
    "friend_request";
  label: string;
  href: string;
  recordId: number | null;
  groupId?: number | null;
  groupName?: string | null;
}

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

export interface ViewerExpenseContribution {
  id: number;
  title: string;
  date: string;
  paidCents: number;
  shareCents: number;
}

export interface ViewerPaymentContribution {
  id: number;
  direction: "paid" | "received";
  counterpartyId: number;
  counterpartyName: string;
  cents: number;
  date: string;
}

export interface ViewerAdjustmentContribution {
  id: number;
  title: string;
  cents: number;
}

export interface ViewerLedger {
  paidCents: number;
  shareCents: number;
  paymentNetCents: number;
  adjustmentNetCents: number;
  explainedNetCents: number;
  expenses: ViewerExpenseContribution[];
  payments: ViewerPaymentContribution[];
  adjustments: ViewerAdjustmentContribution[];
}

export interface DebtExplanationCoverage {
  expensesListed: number;
  expensesTotal: number;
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
  partialCoverage: boolean;
  coverage: DebtExplanationCoverage;
  attributionDisclosures: string[];
  roundingNote: string | null;
  expenses: DebtExpenseBreakdown[];
  repayments: DebtSettlementBreakdown[];
  adjustments: DebtAdjustmentBreakdown[];
  viewerLedger: ViewerLedger;
  groupMemberNets?: { userId: number; displayName: string; netCents: number }[];
  groupTransfers?: { from: number; to: number; amountCents: number }[];
  links: DebtEvidenceLink[];
}

export interface LedgerTraceCoverage {
  groupsListed: number;
  groupsTotal: number;
  directPaymentsListed: number;
  directPaymentsTotal: number;
}

export interface LedgerTrace {
  viewerId: number;
  counterpartyId: number;
  counterpartyName: string;
  groups: DebtExplanation[];
  directPayments: {
    id: number;
    payerId: number;
    payerName: string;
    recipientId: number;
    recipientName: string;
    cents: number;
    currency: string;
    date: string;
    note: string;
  }[];
  partialCoverage: boolean;
  coverage: LedgerTraceCoverage;
  disclosures: string[];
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

const DEBT_SIGNAL = /\b(owe|owes|owed)\b/i;
const BALANCE_SIGNAL = /\b(balance|balances|settle|settled|settlement)\b/i;
const QUESTION_SIGNAL = /\b(why|how|explain|tell|break|show|what|detail|breakdown|much)\b/i;
const ENTRY_SIGNAL = /\b(paid|pay|split|add|record|log|expense|receipt|spent)\b/i;
const MONEY_AMOUNT = /(?:[$€£¥₹]\s?\d|\b\d+\.\d{1,2}\b|\b\d+(?:[.,]\d{1,2})?\s?(?:dollars?|euros?|pounds?|yen|won|usd|eur|gbp|jpy|krw)\b)/i;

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
  viewerId: number;
  counterpartyId: number;
  expenseLimit?: number;
}): Promise<DebtExplanation> {
  const groupRows = await sql`
    SELECT g.id, g.name, g.currency
    FROM groups g
    WHERE g.id = ${args.groupId}
      AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.viewerId})
      AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.counterpartyId})`;
  if (groupRows.length === 0) notFound("Group not found");
  const group = groupRows[0];
  const groupName = String(group.name);
  const currency = String(group.currency);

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

  const expenseLimit = args.expenseLimit ?? 2000;
  const expenseIdRows = await sql`
    SELECT e.id, COUNT(*) OVER () AS total_count
    FROM expenses e
    WHERE e.group_id = ${args.groupId} AND e.unit_id IS NULL
      AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${args.viewerId}
      )
      AND EXISTS (SELECT 1 FROM expense_shares es WHERE es.expense_id = e.id)
    ORDER BY e.expense_date, e.id
    LIMIT ${expenseLimit}`;
  const expenseIds = expenseIdRows.map((row) => Number(row.id));
  const expensesTotal = expenseIdRows.length > 0
    ? Number(expenseIdRows[0].total_count ?? expenseIdRows.length)
    : 0;
  let expenseRows: ExpenseShareRow[] = [];
  if (expenseIds.length > 0) {
    expenseRows = await sql`
      SELECT e.id, e.title, e.amount_cents, e.converted_cents, e.currency,
        to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date, e.payer_id, e.split_method,
        es.user_id, es.share_cents
      FROM expenses e
      JOIN expense_shares es ON es.expense_id = e.id
      WHERE e.id = ANY(${expenseIds})
      ORDER BY e.expense_date, e.id, es.user_id` as ExpenseShareRow[];
  }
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
  const viewerExpenses: ViewerExpenseContribution[] = [];
  let bilateralExpenseNetCents = 0;
  let viewerPaidCents = 0;
  let viewerShareCents = 0;
  for (const entry of grouped.values()) {
    const converted = convertExpenseShares({
      amountCents: entry.amountCents,
      convertedCents: entry.convertedCents,
      currency: entry.currency,
      shares: entry.shares,
    });
    const viewerShare = converted.get(args.viewerId)?.cents ?? 0;
    const counterpartyShare = converted.get(args.counterpartyId)?.cents ?? 0;
    const viewerPaid = entry.payerId === args.viewerId ? entry.convertedCents : 0;
    if (viewerPaid > 0 || viewerShare > 0) {
      viewerExpenses.push({
        id: entry.id,
        title: entry.title,
        date: entry.date,
        paidCents: viewerPaid,
        shareCents: viewerShare,
      });
      viewerPaidCents += viewerPaid;
      viewerShareCents += viewerShare;
    }
    const bilateral = (entry.payerId === args.viewerId && counterpartyShare > 0) ||
      (entry.payerId === args.counterpartyId && viewerShare > 0);
    if (!bilateral) continue;
    const convertedRounded = [...converted.values()].some((share) => share.rounded);
    const equalSplitRounded = entry.splitMethod === "equal" && entry.shares.length > 1 &&
      new Set(entry.shares.map((share) => share.shareCents)).size > 1;
    expenseBreakdown.push({
      id: entry.id,
      title: entry.title,
      date: entry.date,
      payerId: entry.payerId,
      convertedCents: entry.convertedCents,
      viewerShareCents: viewerShare,
      counterpartyShareCents: counterpartyShare,
      rounded: convertedRounded || equalSplitRounded,
    });
    bilateralExpenseNetCents += entry.payerId === args.viewerId ? counterpartyShare : -viewerShare;
  }

  const settlementRows = await sql`
    SELECT s.id, s.payer_id, s.recipient_id, s.converted_cents, s.currency,
      to_char(s.settled_date, 'YYYY-MM-DD') AS settled_date
    FROM settlements s
    WHERE s.group_id = ${args.groupId} AND s.unit_id IS NULL
      AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = s.group_id AND gm.user_id = ${args.viewerId}
      )
      AND (s.payer_id = ${args.viewerId} OR s.recipient_id = ${args.viewerId})
    ORDER BY s.settled_date, s.id
    LIMIT 1000`;
  const repayments: DebtSettlementBreakdown[] = [];
  const viewerPayments: ViewerPaymentContribution[] = [];
  let settlementNetCents = 0;
  let viewerPaymentNetCents = 0;
  for (const raw of settlementRows) {
    const payerId = Number(raw.payer_id);
    const recipientId = Number(raw.recipient_id);
    const convertedCents = Number(raw.converted_cents);
    const isDirect = (payerId === args.viewerId && recipientId === args.counterpartyId) ||
      (payerId === args.counterpartyId && recipientId === args.viewerId);
    if (isDirect) {
      repayments.push({
        id: Number(raw.id),
        payerId,
        recipientId,
        convertedCents,
        date: raw.settled_date as string,
      });
      settlementNetCents += payerId === args.viewerId ? convertedCents : -convertedCents;
    }
    const counterpartyId = payerId === args.viewerId ? recipientId : payerId;
    const directionValue = payerId === args.viewerId ? "paid" as const : "received" as const;
    viewerPayments.push({
      id: Number(raw.id),
      direction: directionValue,
      counterpartyId,
      counterpartyName: displayNameFor(balances, counterpartyId),
      cents: convertedCents,
      date: raw.settled_date as string,
    });
    viewerPaymentNetCents += payerId === args.viewerId ? convertedCents : -convertedCents;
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
  const viewerAdjustmentMap = new Map<number, { title: string; cents: number }>();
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
    if (userId === args.viewerId && cents !== 0) {
      const existing = viewerAdjustmentMap.get(id) ?? { title: raw.title as string, cents: 0 };
      existing.cents += raw.side === "owes" ? -cents : cents;
      viewerAdjustmentMap.set(id, existing);
    }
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
  const viewerAdjustmentNetCents = [...viewerAdjustmentMap.values()]
    .reduce((sum, adjustment) => sum + adjustment.cents, 0);
  const expensesListed = grouped.size;
  const partialCoverage = expensesListed < expensesTotal;

  const attributionDisclosures: string[] = [];
  if (nettingDeltaCents !== 0 || multiPartyAdjustments.length > 0 || otherMemberAdjustments.length > 0) {
    attributionDisclosures.push(
      `Balances in ${groupName} are simplified across all members, so this total also reflects other members' expenses and repayments.`
    );
  }
  if (driftCents !== 0) {
    attributionDisclosures.push(
      `The ${groupName} ledger had a rounding drift of ${fmtMoney(Math.abs(driftCents), currency)} assigned to one member's balance.`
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
  if (partialCoverage) {
    const missingExpenses = expensesTotal - expensesListed;
    attributionDisclosures.push(
      `This explanation lists ${expensesListed} of ${expensesTotal} expenses in ${groupName}; ${missingExpenses} ${missingExpenses === 1 ? "expense is" : "expenses are"} left out, so the explained net does not reconcile to the canonical balance.`
    );
  }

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
    groupName,
    currency,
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
    incompleteAttribution: partialCoverage || nettingDeltaCents !== 0 || driftCents !== 0 ||
      multiPartyAdjustments.length > 0 || otherMemberAdjustments.length > 0,
    partialCoverage,
    coverage: { expensesListed, expensesTotal },
    attributionDisclosures,
    roundingNote,
    expenses: expenseBreakdown,
    repayments,
    adjustments,
    viewerLedger: {
      paidCents: viewerPaidCents,
      shareCents: viewerShareCents,
      paymentNetCents: viewerPaymentNetCents,
      adjustmentNetCents: viewerAdjustmentNetCents,
      explainedNetCents: viewerPaidCents - viewerShareCents + viewerPaymentNetCents + viewerAdjustmentNetCents,
      expenses: viewerExpenses,
      payments: viewerPayments,
      adjustments: [...viewerAdjustmentMap.entries()].map(([id, entry]) => ({
        id,
        title: entry.title,
        cents: entry.cents,
      })),
    },
    groupMemberNets: balances.map((b) => ({
      userId: b.userId,
      displayName: b.displayName,
      netCents: b.netCents,
    })),
    groupTransfers: transfers.map((t) => ({
      from: t.from,
      to: t.to,
      amountCents: t.amountCents,
    })),
    links,
  };
}

export async function computeCanonicalDebtTrace(args: {
  viewerId: number;
  counterpartyId: number;
  groupId?: number | null;
  groupLimit?: number;
  directPaymentLimit?: number;
  expenseLimit?: number;
}): Promise<LedgerTrace> {
  const groupLimit = args.groupLimit ?? 20;
  const directPaymentLimit = args.directPaymentLimit ?? 50;
  const people = await sql`
    SELECT u.id, u.display_name
    FROM users u
    WHERE u.id = ${args.counterpartyId} AND u.deleted_at IS NULL AND u.id <> ${args.viewerId}
      AND (
        EXISTS (
          SELECT 1 FROM group_members mine
          JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = u.id
          WHERE mine.user_id = ${args.viewerId}
        )
        OR EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.user_a = LEAST(${args.viewerId}, u.id) AND f.user_b = GREATEST(${args.viewerId}, u.id)
        )
      )`;
  if (people.length === 0) notFound("Person not found");
  const counterpartyName = String(people[0].display_name);

  let groupRows: Record<string, unknown>[];
  if (args.groupId !== null && args.groupId !== undefined) {
    groupRows = await sql`
      SELECT g.id, g.name, COUNT(*) OVER () AS total_count FROM groups g
      WHERE g.id = ${args.groupId}
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.viewerId})
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.counterpartyId})`;
  } else {
    groupRows = await sql`
      SELECT g.id, g.name, COUNT(*) OVER () AS total_count FROM groups g
      JOIN group_members mine ON mine.group_id = g.id AND mine.user_id = ${args.viewerId}
      JOIN group_members theirs ON theirs.group_id = g.id AND theirs.user_id = ${args.counterpartyId}
      ORDER BY g.name, g.id
      LIMIT ${groupLimit}`;
  }
  const groupsTotal = groupRows.length > 0
    ? Number(groupRows[0].total_count ?? groupRows.length)
    : 0;

  const groups: DebtExplanation[] = [];
  for (const row of groupRows) {
    groups.push(await computeCanonicalDebtExplanation({
      groupId: Number(row.id),
      viewerId: args.viewerId,
      counterpartyId: args.counterpartyId,
      expenseLimit: args.expenseLimit,
    }));
  }

  const directRows = await sql`
    SELECT s.id, s.payer_id, p.display_name AS payer_name, s.recipient_id, r.display_name AS recipient_name,
      COUNT(*) OVER () AS total_count,
      s.converted_cents, s.currency, to_char(s.settled_date, 'YYYY-MM-DD') AS settled_date, s.note
    FROM settlements s
    JOIN users p ON p.id = s.payer_id
    JOIN users r ON r.id = s.recipient_id
    WHERE s.group_id IS NULL
      AND ((s.payer_id = ${args.viewerId} AND s.recipient_id = ${args.counterpartyId})
        OR (s.payer_id = ${args.counterpartyId} AND s.recipient_id = ${args.viewerId}))
    ORDER BY s.settled_date, s.id
    LIMIT ${directPaymentLimit}`;
  const groupsListed = groups.length;
  const directPaymentsListed = directRows.length;
  const directPaymentsTotal = directRows.length > 0
    ? Number(directRows[0].total_count ?? directRows.length)
    : 0;
  const disclosures: string[] = [];
  if (groupsListed < groupsTotal) {
    const missingGroups = groupsTotal - groupsListed;
    disclosures.push(
      `Only ${groupsListed} of ${groupsTotal} shared groups are included; ${missingGroups} ${missingGroups === 1 ? "group is" : "groups are"} left out.`
    );
  }
  if (directPaymentsListed < directPaymentsTotal) {
    const missingPayments = directPaymentsTotal - directPaymentsListed;
    disclosures.push(
      `Only ${directPaymentsListed} of ${directPaymentsTotal} direct payments are shown; ${missingPayments} ${missingPayments === 1 ? "direct payment is" : "direct payments are"} left out.`
    );
  }

  return {
    viewerId: args.viewerId,
    counterpartyId: args.counterpartyId,
    counterpartyName,
    groups,
    directPayments: directRows.map((row) => ({
      id: Number(row.id),
      payerId: Number(row.payer_id),
      payerName: String(row.payer_name),
      recipientId: Number(row.recipient_id),
      recipientName: String(row.recipient_name),
      cents: Number(row.converted_cents),
      currency: String(row.currency),
      date: String(row.settled_date),
      note: String(row.note ?? ""),
    })),
    partialCoverage: disclosures.length > 0 || groups.some((group) => group.partialCoverage),
    coverage: { groupsListed, groupsTotal, directPaymentsListed, directPaymentsTotal },
    disclosures,
  };
}
