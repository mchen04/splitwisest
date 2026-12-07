import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ sql: vi.fn() }));
const balancesMock = vi.hoisted(() => vi.fn());

vi.mock("../db", () => ({ sql: db.sql }));
vi.mock("../balances", () => ({ groupBalances: balancesMock }));

import {
  computeCanonicalDebtExplanation,
  computeCanonicalDebtTrace,
  convertExpenseShares,
  inferTopic,
  matchMemberIds,
} from "../ai-debt-explanation";

const members = [
  { id: 1, displayName: "Ada", username: "ada" },
  { id: 2, displayName: "Ben", username: "ben" },
  { id: 3, displayName: "Cy", username: "cy" },
];

type Row = Record<string, unknown>;

const defaultBalances = [
  { userId: 1, displayName: "Ada", netCents: 700 },
  { userId: 2, displayName: "Ben", netCents: -700 },
  { userId: 3, displayName: "Cy", netCents: 0 },
];

const defaultExpenses: Row[] = [
  {
    id: 5, title: "Dinner", amount_cents: 2000, converted_cents: 2000, currency: "USD",
    expense_date: "2026-12-04", payer_id: 1, split_method: "equal", user_id: 1, share_cents: 1000,
  },
  {
    id: 5, title: "Dinner", amount_cents: 2000, converted_cents: 2000, currency: "USD",
    expense_date: "2026-12-04", payer_id: 1, split_method: "equal", user_id: 2, share_cents: 1000,
  },
];

const defaultSettlements: Row[] = [
  { id: 11, payer_id: 1, recipient_id: 2, converted_cents: 300, currency: "USD", settled_date: "2026-12-05" },
];

const defaultAdjustments: Row[] = [
  { id: 21, title: "Adjustment", side: "owes", user_id: 1, share_cents: 600 },
  { id: 21, title: "Adjustment", side: "receives", user_id: 2, share_cents: 600 },
];

const defaultDirectPayments: Row[] = [
  {
    id: 30, payer_id: 1, payer_name: "Ada", recipient_id: 2, recipient_name: "Ben",
    converted_cents: 250, currency: "USD", settled_date: "2026-12-05", note: "cash",
  },
];

interface ExplanationFixture {
  balances?: { userId: number; displayName: string; netCents: number }[];
  expenses?: Row[];
  expenseTotal?: number;
  expenseLimit?: number;
  settlements?: Row[];
  adjustments?: Row[];
}

function queueExplanationQueries(args?: ExplanationFixture) {
  balancesMock.mockResolvedValueOnce(args?.balances ?? defaultBalances);
  const expenses = args?.expenses ?? defaultExpenses;
  const ids: number[] = [];
  for (const row of expenses) {
    const id = Number(row.id);
    if (!ids.includes(id)) ids.push(id);
  }
  const listedIds = ids.slice(0, args?.expenseLimit ?? ids.length);
  const total = args?.expenseTotal ?? ids.length;
  db.sql.mockResolvedValueOnce(listedIds.map((id) => ({ id, total_count: total })));
  if (listedIds.length > 0) {
    db.sql.mockResolvedValueOnce(expenses.filter((row) => listedIds.includes(Number(row.id))));
  }
  db.sql.mockResolvedValueOnce(args?.settlements ?? defaultSettlements);
  db.sql.mockResolvedValueOnce(args?.adjustments ?? defaultAdjustments);
}

function explainRows(args?: ExplanationFixture & {
  groupId?: number;
  groupName?: string;
  currency?: string;
}) {
  const groupId = args?.groupId ?? 7;
  db.sql.mockResolvedValueOnce([{ id: groupId, name: args?.groupName ?? "Eaters", currency: args?.currency ?? "USD" }]);
  queueExplanationQueries(args);
}

function queueTrace(args: {
  groups: (ExplanationFixture & { id: number; name: string })[];
  groupsTotal?: number;
  directPayments?: Row[];
  directPaymentsTotal?: number;
}) {
  db.sql.mockResolvedValueOnce([{ id: 2, display_name: "Ben" }]);
  const groupsTotal = args.groupsTotal ?? args.groups.length;
  db.sql.mockResolvedValueOnce(args.groups.map((group) => ({ id: group.id, name: group.name, total_count: groupsTotal })));
  for (const group of args.groups) {
    db.sql.mockResolvedValueOnce([{ id: group.id, name: group.name, currency: "USD" }]);
    queueExplanationQueries(group);
  }
  const payments = args.directPayments ?? defaultDirectPayments;
  const paymentsTotal = args.directPaymentsTotal ?? payments.length;
  db.sql.mockResolvedValueOnce(payments.map((payment) => ({ ...payment, total_count: paymentsTotal })));
}

beforeEach(() => {
  db.sql.mockReset();
  balancesMock.mockReset();
});

describe("topic and member matching", () => {
  it("infers the active topic from user text", () => {
    expect(inferTopic("Why do I owe Ben?")).toBe("debt_explanation");
    expect(inferTopic("I paid $30 for dinner")).toBe("expense_entry");
    expect(inferTopic("hello")).toBe("general");
  });

  it("matches members by name or username and excludes the viewer", () => {
    expect(matchMemberIds("Ben and cy", members, 1).sort()).toEqual([2, 3]);
    expect(matchMemberIds("ada", members, 1)).toEqual([]);
  });
});

describe("exact converted shares", () => {
  it("passes through same-currency two-decimal shares", () => {
    const shares = convertExpenseShares({
      amountCents: 1000, convertedCents: 1000, currency: "USD",
      shares: [{ userId: 1, shareCents: 500 }, { userId: 2, shareCents: 500 }],
    });
    expect(shares.get(1)).toEqual({ cents: 500, rounded: false });
  });

  it("distributes a foreign-currency remainder by largest remainder", () => {
    const shares = convertExpenseShares({
      amountCents: 300, convertedCents: 100, currency: "USD",
      shares: [
        { userId: 1, shareCents: 100 },
        { userId: 2, shareCents: 100 },
        { userId: 3, shareCents: 100 },
      ],
    });
    expect([...shares.values()].map((share) => share.cents).reduce((sum, cents) => sum + cents, 0)).toBe(100);
    expect([...shares.values()].filter((share) => share.rounded)).toHaveLength(3);
  });

  it("keeps zero-decimal currencies in whole units", () => {
    const shares = convertExpenseShares({
      amountCents: 100, convertedCents: 300, currency: "JPY",
      shares: [{ userId: 1, shareCents: 50 }, { userId: 2, shareCents: 50 }],
    });
    expect([...shares.values()].map((share) => share.cents)).toEqual([200, 100]);
    expect([...shares.values()].every((share) => share.cents % 100 === 0)).toBe(true);
  });
});

describe("canonical ledger explanation", () => {
  it("states the simplified transfer and the contributing records", async () => {
    explainRows();
    const explanation = await computeCanonicalDebtExplanation({ groupId: 7, viewerId: 1, counterpartyId: 2 });
    expect(explanation.groupName).toBe("Eaters");
    expect(explanation.currency).toBe("USD");
    expect(explanation.direction).toBe("counterparty_owes_viewer");
    expect(explanation.canonicalTransferCents).toBe(700);
    expect(explanation.canonicalSignedCents).toBe(700);
    expect(explanation.expenses).toEqual([
      expect.objectContaining({ id: 5, title: "Dinner", viewerShareCents: 1000, counterpartyShareCents: 1000 }),
    ]);
    expect(explanation.repayments).toEqual([
      expect.objectContaining({ id: 11, payerId: 1, recipientId: 2, convertedCents: 300 }),
    ]);
    expect(explanation.adjustments).toEqual([
      expect.objectContaining({ id: 21, kind: "one_to_one", viewerCents: -600, counterpartyCents: 600 }),
    ]);
    expect(explanation.nettingDeltaCents).toBe(0);
    expect(explanation.partialCoverage).toBe(false);
    expect(explanation.coverage).toEqual({ expensesListed: 1, expensesTotal: 1 });
    expect(explanation.attributionDisclosures.some((disclosure) => disclosure.includes("left out"))).toBe(false);
  });

  it("explains the viewer's own group net from paid, shares, payments and adjustments", async () => {
    explainRows();
    const explanation = await computeCanonicalDebtExplanation({ groupId: 7, viewerId: 1, counterpartyId: 2 });
    expect(explanation.viewerGroupNetCents).toBe(700);
    expect(explanation.viewerLedger).toMatchObject({
      paidCents: 2000,
      shareCents: 1000,
      paymentNetCents: 300,
      adjustmentNetCents: -600,
      explainedNetCents: 700,
    });
    expect(explanation.viewerLedger.expenses).toEqual([
      { id: 5, title: "Dinner", date: "2026-12-04", paidCents: 2000, shareCents: 1000 },
    ]);
    expect(explanation.viewerLedger.payments).toEqual([
      { id: 11, direction: "paid", counterpartyId: 2, counterpartyName: "Ben", cents: 300, date: "2026-12-05" },
    ]);
    expect(explanation.viewerLedger.adjustments).toEqual([{ id: 21, title: "Adjustment", cents: -600 }]);
  });

  it("keeps every share of each listed expense when the expense cap falls mid-expense", async () => {
    explainRows({
      expenses: [
        {
          id: 5, title: "Dinner", amount_cents: 3000, converted_cents: 3000, currency: "USD",
          expense_date: "2026-12-04", payer_id: 1, split_method: "equal", user_id: 1, share_cents: 1500,
        },
        {
          id: 5, title: "Dinner", amount_cents: 3000, converted_cents: 3000, currency: "USD",
          expense_date: "2026-12-04", payer_id: 1, split_method: "equal", user_id: 2, share_cents: 1000,
        },
        {
          id: 5, title: "Dinner", amount_cents: 3000, converted_cents: 3000, currency: "USD",
          expense_date: "2026-12-04", payer_id: 1, split_method: "equal", user_id: 3, share_cents: 500,
        },
        {
          id: 9, title: "Taxi", amount_cents: 1000, converted_cents: 1000, currency: "USD",
          expense_date: "2026-12-05", payer_id: 2, split_method: "equal", user_id: 1, share_cents: 500,
        },
        {
          id: 9, title: "Taxi", amount_cents: 1000, converted_cents: 1000, currency: "USD",
          expense_date: "2026-12-05", payer_id: 2, split_method: "equal", user_id: 2, share_cents: 500,
        },
      ],
      expenseTotal: 2,
      expenseLimit: 1,
    });
    const explanation = await computeCanonicalDebtExplanation({
      groupId: 7, viewerId: 1, counterpartyId: 2, expenseLimit: 1,
    });
    expect(explanation.expenses).toEqual([
      expect.objectContaining({ id: 5, viewerShareCents: 1500, counterpartyShareCents: 1000 }),
    ]);
    expect(explanation.expenses.some((expense) => expense.id === 9)).toBe(false);
    expect(explanation.viewerLedger.expenses).toEqual([
      { id: 5, title: "Dinner", date: "2026-12-04", paidCents: 3000, shareCents: 1500 },
    ]);
    expect(explanation.coverage).toEqual({ expensesListed: 1, expensesTotal: 2 });
    expect(explanation.partialCoverage).toBe(true);
    expect(explanation.attributionDisclosures.some((disclosure) =>
      disclosure.includes("lists 1 of 2 expenses") &&
      disclosure.includes("does not reconcile to the canonical balance")
    )).toBe(true);
  });

  it("only reads a group where both people are current members", async () => {
    explainRows();
    await computeCanonicalDebtExplanation({ groupId: 7, viewerId: 1, counterpartyId: 2 });
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("group_members");
    expect(db.sql.mock.calls[0].slice(1)).toEqual(expect.arrayContaining([7, 1, 2]));
  });

  it("omits any claim that only one group's ledger is read", async () => {
    explainRows();
    const explanation = await computeCanonicalDebtExplanation({ groupId: 7, viewerId: 1, counterpartyId: 2 });
    expect(explanation.attributionDisclosures.join(" ")).not.toContain("Only Eaters");
    expect(explanation.attributionDisclosures.join(" ")).not.toContain("never read");
  });

  it("does not find a group when the person is not a member", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(computeCanonicalDebtExplanation({ groupId: 7, viewerId: 1, counterpartyId: 2 }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe("ledger trace", () => {
  it("traces one shared group and includes direct non-group payments", async () => {
    queueTrace({ groups: [{ id: 7, name: "Eaters" }] });
    const trace = await computeCanonicalDebtTrace({ viewerId: 1, counterpartyId: 2 });
    expect(trace.counterpartyName).toBe("Ben");
    expect(trace.groups).toHaveLength(1);
    expect(trace.groups[0].canonicalTransferCents).toBe(700);
    expect(trace.directPayments).toEqual([
      expect.objectContaining({ id: 30, payerId: 1, recipientId: 2, cents: 250, note: "cash" }),
    ]);
    expect(trace.partialCoverage).toBe(false);
    expect(trace.coverage).toEqual({
      groupsListed: 1, groupsTotal: 1, directPaymentsListed: 1, directPaymentsTotal: 1,
    });
    expect(trace.disclosures).toEqual([]);
  });

  it("flags the group cap with listed and total counts", async () => {
    queueTrace({
      groups: [
        { id: 7, name: "Eaters" },
        { id: 8, name: "Work" },
      ],
      groupsTotal: 5,
    });
    const trace = await computeCanonicalDebtTrace({ viewerId: 1, counterpartyId: 2, groupLimit: 2 });
    expect(trace.groups).toHaveLength(2);
    expect(trace.coverage).toEqual({
      groupsListed: 2, groupsTotal: 5, directPaymentsListed: 1, directPaymentsTotal: 1,
    });
    expect(trace.partialCoverage).toBe(true);
    expect(trace.disclosures).toEqual([expect.stringContaining("2 of 5 shared groups")]);
  });

  it("flags the direct payment cap with listed and total counts", async () => {
    queueTrace({
      groups: [{ id: 7, name: "Eaters" }],
      directPayments: [
        {
          id: 30, payer_id: 1, payer_name: "Ada", recipient_id: 2, recipient_name: "Ben",
          converted_cents: 250, currency: "USD", settled_date: "2026-12-05", note: "cash",
        },
        {
          id: 31, payer_id: 2, payer_name: "Ben", recipient_id: 1, recipient_name: "Ada",
          converted_cents: 150, currency: "USD", settled_date: "2026-12-06", note: "bank",
        },
      ],
      directPaymentsTotal: 4,
    });
    const trace = await computeCanonicalDebtTrace({ viewerId: 1, counterpartyId: 2, directPaymentLimit: 2 });
    expect(trace.directPayments).toHaveLength(2);
    expect(trace.coverage).toEqual({
      groupsListed: 1, groupsTotal: 1, directPaymentsListed: 2, directPaymentsTotal: 4,
    });
    expect(trace.partialCoverage).toBe(true);
    expect(trace.disclosures).toEqual([expect.stringContaining("2 of 4 direct payments")]);
  });

  it("refuses a person outside the viewer's groups and friendships", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(computeCanonicalDebtTrace({ viewerId: 1, counterpartyId: 2 }))
      .rejects.toMatchObject({ status: 404 });
  });
});
