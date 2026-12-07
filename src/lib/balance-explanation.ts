import { sql } from "./db";
import { badRequest, forbidden, notFound } from "./api";
import {
  computeCanonicalDebtExplanation,
  convertExpenseShares,
  type DebtExplanation,
  type DebtDirection,
} from "./ai-debt-explanation";
import { fmtMoney } from "./money";

export type BalanceExplanationKind = "expense" | "repayment" | "adjustment" | "simplification" | "carry_forward";

export interface BalanceExplanationEntry {
  kind: BalanceExplanationKind;
  id: number | null;
  title: string;
  date: string | null;
  signedCents: number;
  detail: string;
  href: string | null;
}

export interface SimplificationPath {
  viewerGroupNetCents: number;
  counterpartyGroupNetCents: number;
  directBilateralNetCents: number;
  nettingDeltaCents: number;
  memberNets: { userId: number; displayName: string; netCents: number }[];
  transfers: { fromId: number; fromName: string; toId: number; toName: string; amountCents: number }[];
}

export interface BalanceExplanation {
  scope: "group" | "direct";
  groupId: number | null;
  groupName: string | null;
  currency: string;
  friendId: number;
  friendName: string;
  canonicalSignedCents: number;
  canonicalTransferCents: number;
  direction: DebtDirection;
  simplified: boolean;
  entries: BalanceExplanationEntry[];
  earlierEntries?: BalanceExplanationEntry[];
  relatedEntries?: BalanceExplanationEntry[];
  simplificationPath?: SimplificationPath;
  disclosures: string[];
}

const CARRY_FORWARD_THRESHOLD = 6;

export function trimSettledHistory(bilateralEntries: BalanceExplanationEntry[]): {
  active: BalanceExplanationEntry[];
  earlier: BalanceExplanationEntry[];
} {
  if (bilateralEntries.length === 0) return { active: [], earlier: [] };
  const kindOrder = (kind: BalanceExplanationKind) => (kind === "expense" ? 0 : 1);
  const sorted = [...bilateralEntries].sort((a, b) =>
    (a.date ?? "").localeCompare(b.date ?? "")
    || kindOrder(a.kind) - kindOrder(b.kind)
    || (a.id ?? 0) - (b.id ?? 0)
  );

  let running = 0;
  let lastZeroIndex = -1;
  for (let i = 0; i < sorted.length; i++) {
    running += sorted[i].signedCents;
    if (running === 0) lastZeroIndex = i;
  }

  if (lastZeroIndex >= 0) {
    return {
      active: sorted.slice(lastZeroIndex + 1),
      earlier: sorted.slice(0, lastZeroIndex + 1),
    };
  }

  if (sorted.length > CARRY_FORWARD_THRESHOLD) {
    let lastRepaymentIndex = -1;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].kind === "repayment") {
        lastRepaymentIndex = i;
        break;
      }
    }
    if (lastRepaymentIndex >= 1) {
      const earlier = sorted.slice(0, lastRepaymentIndex + 1);
      const carryForwardCents = earlier.reduce((sum, entry) => sum + entry.signedCents, 0);
      const cutoffDate = earlier[earlier.length - 1].date;
      const carryForward: BalanceExplanationEntry = {
        kind: "carry_forward",
        id: null,
        title: `Earlier balance (${earlier.length} items)`,
        date: cutoffDate,
        signedCents: carryForwardCents,
        detail: cutoffDate ? `Net balance through ${cutoffDate}` : "Net earlier balance",
        href: null,
      };
      return {
        active: [carryForward, ...sorted.slice(lastRepaymentIndex + 1)],
        earlier,
      };
    }
  }

  return { active: sorted, earlier: [] };
}

function nameFor(names: Map<number, string>, userId: number, viewerId: number): string {
  if (userId === viewerId) return "You";
  return names.get(userId) ?? `Member ${userId}`;
}

function reconcile(entries: BalanceExplanationEntry[], canonicalSignedCents: number): void {
  const total = entries.reduce((sum, entry) => sum + entry.signedCents, 0);
  if (total !== canonicalSignedCents) {
    throw new Error(`Balance explanation does not reconcile (${total} vs ${canonicalSignedCents})`);
  }
}

export function buildGroupBalanceExplanation(
  explanation: DebtExplanation,
  names: Map<number, string>,
): BalanceExplanation {
  const bilateralEntries: BalanceExplanationEntry[] = [];
  const trailingEntries: BalanceExplanationEntry[] = [];

  for (const expense of explanation.expenses) {
    bilateralEntries.push({
      kind: "expense",
      id: expense.id,
      title: expense.title,
      date: expense.date,
      signedCents: expense.payerId === explanation.viewerId
        ? expense.counterpartyShareCents
        : -expense.viewerShareCents,
      detail: `${nameFor(names, expense.payerId, explanation.viewerId)} paid ${fmtMoney(expense.convertedCents, explanation.currency)}`,
      href: `/groups/${explanation.groupId}?expense=${expense.id}`,
    });
  }

  for (const repayment of explanation.repayments) {
    bilateralEntries.push({
      kind: "repayment",
      id: repayment.id,
      title: "Payment",
      date: repayment.date,
      signedCents: repayment.payerId === explanation.viewerId
        ? repayment.convertedCents
        : -repayment.convertedCents,
      detail: `${nameFor(names, repayment.payerId, explanation.viewerId)} paid ${repayment.recipientId === explanation.viewerId ? "you" : nameFor(names, repayment.recipientId, explanation.viewerId)}`,
      href: `/groups/${explanation.groupId}?tab=balances&payment=${repayment.id}`,
    });
  }

  for (const adjustment of explanation.adjustments) {
    if (adjustment.kind !== "one_to_one" || adjustment.viewerCents === 0) continue;
    trailingEntries.push({
      kind: "adjustment",
      id: adjustment.id,
      title: adjustment.title,
      date: null,
      signedCents: adjustment.viewerCents,
      detail: "Balance adjustment",
      href: `/groups/${explanation.groupId}?tab=balances&adjustment=${adjustment.id}`,
    });
  }

  if (explanation.nettingDeltaCents !== 0) {
    trailingEntries.push({
      kind: "simplification",
      id: null,
      title: "Group simplification",
      date: null,
      signedCents: explanation.nettingDeltaCents,
      detail: `Netted with other members in ${explanation.groupName}`,
      href: `/groups/${explanation.groupId}?tab=balances`,
    });
  }

  const trimmed = trimSettledHistory(bilateralEntries);
  const entries = [...trimmed.active, ...trailingEntries];

  reconcile(entries, explanation.canonicalSignedCents);

  const scopeDisclosure = `Only ${explanation.groupName}'s ledger is included; balances in other groups are never read.`;
  const disclosures = [...new Set(explanation.attributionDisclosures.filter((disclosure) => disclosure !== scopeDisclosure))];

  const memberNameMap = new Map(names);
  for (const member of explanation.groupMemberNets ?? []) {
    if (!memberNameMap.has(member.userId)) memberNameMap.set(member.userId, member.displayName);
  }
  const simplificationPath: SimplificationPath | undefined = explanation.nettingDeltaCents !== 0
    ? {
        viewerGroupNetCents: explanation.viewerGroupNetCents,
        counterpartyGroupNetCents: explanation.counterpartyGroupNetCents,
        directBilateralNetCents: explanation.directBilateralNetCents,
        nettingDeltaCents: explanation.nettingDeltaCents,
        memberNets: (explanation.groupMemberNets ?? [])
          .filter((member) => member.netCents !== 0)
          .map((member) => ({
            userId: member.userId,
            displayName: nameFor(memberNameMap, member.userId, explanation.viewerId),
            netCents: member.netCents,
          })),
        transfers: (explanation.groupTransfers ?? []).map((transfer) => ({
          fromId: transfer.from,
          fromName: nameFor(memberNameMap, transfer.from, explanation.viewerId),
          toId: transfer.to,
          toName: nameFor(memberNameMap, transfer.to, explanation.viewerId),
          amountCents: transfer.amountCents,
        })),
      }
    : undefined;

  return {
    scope: "group",
    groupId: explanation.groupId,
    groupName: explanation.groupName,
    currency: explanation.currency,
    friendId: explanation.counterpartyId,
    friendName: explanation.counterpartyName,
    canonicalSignedCents: explanation.canonicalSignedCents,
    canonicalTransferCents: explanation.canonicalTransferCents,
    direction: explanation.direction,
    simplified: explanation.nettingDeltaCents !== 0 ||
      explanation.adjustments.some((adjustment) => adjustment.kind !== "one_to_one"),
    entries,
    ...(trimmed.earlier.length > 0 ? { earlierEntries: trimmed.earlier } : {}),
    ...(simplificationPath ? { simplificationPath } : {}),
    disclosures,
  };
}

export function buildRelatedBalanceEntries(args: {
  groupId: number;
  viewerId: number;
  currency: string;
  names: Map<number, string>;
  expenses: {
    id: number;
    title: string;
    date: string;
    payerId: number;
    convertedCents: number;
    viewerShareCents: number;
  }[];
  repayments: {
    id: number;
    payerId: number;
    recipientId: number;
    convertedCents: number;
    date: string;
  }[];
}): BalanceExplanationEntry[] {
  const entries: { date: string; id: number; entry: BalanceExplanationEntry }[] = [];
  for (const expense of args.expenses) {
    entries.push({
      date: expense.date,
      id: expense.id,
      entry: {
        kind: "expense",
        id: expense.id,
        title: expense.title,
        date: expense.date,
        signedCents: expense.payerId === args.viewerId
          ? expense.convertedCents - expense.viewerShareCents
          : -expense.viewerShareCents,
        detail: `${nameFor(args.names, expense.payerId, args.viewerId)} paid ${fmtMoney(expense.convertedCents, args.currency)}`,
        href: `/groups/${args.groupId}?expense=${expense.id}`,
      },
    });
  }
  for (const repayment of args.repayments) {
    entries.push({
      date: repayment.date,
      id: repayment.id,
      entry: {
        kind: "repayment",
        id: repayment.id,
        title: "Payment",
        date: repayment.date,
        signedCents: repayment.payerId === args.viewerId ? repayment.convertedCents : -repayment.convertedCents,
        detail: `${nameFor(args.names, repayment.payerId, args.viewerId)} paid ${repayment.recipientId === args.viewerId ? "you" : nameFor(args.names, repayment.recipientId, args.viewerId)}`,
        href: `/groups/${args.groupId}?tab=balances&payment=${repayment.id}`,
      },
    });
  }
  return entries
    .sort((left, right) => right.date.localeCompare(left.date) || right.id - left.id)
    .slice(0, 5)
    .map((item) => item.entry);
}

export async function loadGroupBalanceExplanation(args: {
  viewerId: number;
  friendId: number;
  groupId: number;
}): Promise<BalanceExplanation> {
  const groupRows = await sql`
    SELECT g.name, g.currency,
      EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.viewerId}
      ) AS viewer_member,
      EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${args.friendId}
      ) AS friend_member
    FROM groups g WHERE g.id = ${args.groupId}`;
  if (!groupRows[0]) notFound("Group not found");
  if (!groupRows[0].viewer_member) forbidden("You are not a member of this group");
  if (!groupRows[0].friend_member) notFound("Member not found");

  const explanation = await computeCanonicalDebtExplanation({
    groupId: args.groupId,
    viewerId: args.viewerId,
    counterpartyId: args.friendId,
  });

  const relatedExpenses: {
    id: number;
    title: string;
    date: string;
    payerId: number;
    convertedCents: number;
    viewerShareCents: number;
  }[] = [];
  const relatedRepayments: {
    id: number;
    payerId: number;
    recipientId: number;
    convertedCents: number;
    date: string;
  }[] = [];
  if (explanation.nettingDeltaCents !== 0) {
    const expenseRows = await sql`
      SELECT e.id, e.title, e.amount_cents, e.converted_cents, e.currency,
        to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date, e.payer_id,
        es.user_id, es.share_cents
      FROM expenses e
      JOIN expense_shares es ON es.expense_id = e.id
      WHERE e.group_id = ${args.groupId} AND e.unit_id IS NULL
        AND EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${args.viewerId}
        )
        AND e.id IN (
          SELECT recent.id FROM expenses recent
          WHERE recent.group_id = ${args.groupId} AND recent.unit_id IS NULL
            AND (
              recent.payer_id = ${args.viewerId}
              OR EXISTS (
                SELECT 1 FROM expense_shares mine WHERE mine.expense_id = recent.id AND mine.user_id = ${args.viewerId}
              )
            )
          ORDER BY recent.expense_date DESC, recent.id DESC
          LIMIT 5
        )
      ORDER BY e.expense_date DESC, e.id DESC, es.user_id`;
    const grouped = new Map<number, {
      id: number;
      title: string;
      amountCents: number;
      convertedCents: number;
      currency: string;
      date: string;
      payerId: number;
      shares: { userId: number; shareCents: number }[];
    }>();
    for (const raw of expenseRows) {
      const id = Number(raw.id);
      const entry = grouped.get(id) ?? {
        id,
        title: String(raw.title),
        amountCents: Number(raw.amount_cents),
        convertedCents: Number(raw.converted_cents),
        currency: String(raw.currency),
        date: raw.expense_date as string,
        payerId: Number(raw.payer_id),
        shares: [],
      };
      entry.shares.push({ userId: Number(raw.user_id), shareCents: Number(raw.share_cents) });
      grouped.set(id, entry);
    }
    for (const entry of grouped.values()) {
      const converted = convertExpenseShares({
        amountCents: entry.amountCents,
        convertedCents: entry.convertedCents,
        currency: entry.currency,
        shares: entry.shares,
      });
      relatedExpenses.push({
        id: entry.id,
        title: entry.title,
        date: entry.date,
        payerId: entry.payerId,
        convertedCents: entry.convertedCents,
        viewerShareCents: converted.get(args.viewerId)?.cents ?? 0,
      });
    }

    const settlementRows = await sql`
      SELECT id, payer_id, recipient_id, converted_cents, to_char(settled_date, 'YYYY-MM-DD') AS settled_date
      FROM settlements
      WHERE group_id = ${args.groupId} AND unit_id IS NULL
        AND EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = settlements.group_id AND gm.user_id = ${args.viewerId}
        )
        AND (payer_id = ${args.viewerId} OR recipient_id = ${args.viewerId})
      ORDER BY settled_date DESC, id DESC
      LIMIT 5`;
    for (const raw of settlementRows) {
      relatedRepayments.push({
        id: Number(raw.id),
        payerId: Number(raw.payer_id),
        recipientId: Number(raw.recipient_id),
        convertedCents: Number(raw.converted_cents),
        date: raw.settled_date as string,
      });
    }
  }

  const userIds = new Set<number>([args.viewerId, args.friendId]);
  for (const expense of explanation.expenses) userIds.add(expense.payerId);
  for (const repayment of explanation.repayments) {
    userIds.add(repayment.payerId);
    userIds.add(repayment.recipientId);
  }
  for (const expense of relatedExpenses) userIds.add(expense.payerId);
  for (const repayment of relatedRepayments) {
    userIds.add(repayment.payerId);
    userIds.add(repayment.recipientId);
  }
  const userRows = await sql`SELECT id, display_name FROM users WHERE id = ANY(${[...userIds]})`;
  const names = new Map<number, string>(userRows.map((row) => [Number(row.id), String(row.display_name)]));

  const result = buildGroupBalanceExplanation(explanation, names);
  if (explanation.nettingDeltaCents !== 0) {
    result.relatedEntries = buildRelatedBalanceEntries({
      groupId: args.groupId,
      viewerId: args.viewerId,
      currency: String(groupRows[0].currency),
      names,
      expenses: relatedExpenses,
      repayments: relatedRepayments,
    });
  }
  return result;
}

export async function loadDirectBalanceExplanation(args: {
  viewerId: number;
  friendId: number;
  currency: string;
}): Promise<BalanceExplanation> {
  const friendRows = await sql`
    SELECT u.id, u.display_name
    FROM users u
    WHERE u.id = ${args.friendId} AND u.deleted_at IS NULL
      AND (
        EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.user_a = LEAST(${args.viewerId}::bigint, u.id)
            AND f.user_b = GREATEST(${args.viewerId}::bigint, u.id)
        )
        OR EXISTS (
          SELECT 1 FROM group_members mine
          JOIN group_members theirs ON theirs.group_id = mine.group_id
          WHERE mine.user_id = ${args.viewerId} AND theirs.user_id = u.id
        )
      )`;
  if (!friendRows[0]) notFound("Friend not found");
  const friendName = String(friendRows[0].display_name);

  const rows = await sql`
    SELECT id, payer_id, recipient_id, converted_cents, note,
      to_char(settled_date, 'YYYY-MM-DD') AS settled_date
    FROM settlements
    WHERE group_id IS NULL AND unit_id IS NULL AND currency = ${args.currency}
      AND (
        (payer_id = ${args.viewerId} AND recipient_id = ${args.friendId})
        OR (payer_id = ${args.friendId} AND recipient_id = ${args.viewerId})
      )
    ORDER BY settled_date, id`;

  const rawEntries: BalanceExplanationEntry[] = rows.map((row) => {
    const payerId = Number(row.payer_id);
    const recipientId = Number(row.recipient_id);
    const convertedCents = Number(row.converted_cents);
    return {
      kind: "repayment",
      id: Number(row.id),
      title: String(row.note || "Direct payment"),
      date: row.settled_date as string,
      signedCents: payerId === args.viewerId ? convertedCents : -convertedCents,
      detail: `${payerId === args.viewerId ? "You" : friendName} paid ${recipientId === args.viewerId ? "you" : friendName}`,
      href: `/people/${args.friendId}`,
    };
  });

  const canonicalSignedCents = rawEntries.reduce((sum, entry) => sum + entry.signedCents, 0);
  const trimmed = trimSettledHistory(rawEntries);
  reconcile(trimmed.active, canonicalSignedCents);
  const direction: DebtDirection = canonicalSignedCents < 0
    ? "viewer_owes_counterparty"
    : canonicalSignedCents > 0 ? "counterparty_owes_viewer" : "settled";

  return {
    scope: "direct",
    groupId: null,
    groupName: null,
    currency: args.currency,
    friendId: args.friendId,
    friendName,
    canonicalSignedCents,
    canonicalTransferCents: Math.abs(canonicalSignedCents),
    direction,
    simplified: false,
    entries: trimmed.active,
    ...(trimmed.earlier.length > 0 ? { earlierEntries: trimmed.earlier } : {}),
    disclosures: [`Only direct payments in ${args.currency} are included.`],
  };
}

export async function loadBalanceExplanation(args: {
  viewerId: number;
  friendId: number;
  groupId: number | null;
  currency: string | null;
}): Promise<BalanceExplanation> {
  if (args.groupId !== null) {
    return loadGroupBalanceExplanation({
      viewerId: args.viewerId,
      friendId: args.friendId,
      groupId: args.groupId,
    });
  }
  if (args.currency === null) badRequest("currency is required for a direct balance");
  return loadDirectBalanceExplanation({
    viewerId: args.viewerId,
    friendId: args.friendId,
    currency: args.currency,
  });
}
