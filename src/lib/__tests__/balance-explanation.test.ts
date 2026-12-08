import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ sql: vi.fn() }));
const computeCanonicalDebtExplanation = vi.hoisted(() => vi.fn());

vi.mock("../db", () => ({ sql: db.sql }));
vi.mock("../ai-debt-explanation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ai-debt-explanation")>();
  return { ...actual, computeCanonicalDebtExplanation };
});

import {
  buildGroupBalanceExplanation,
  buildRelatedBalanceEntries,
  groupExplanationFromRows,
  loadDirectBalanceExplanation,
  loadGroupBalanceExplanation,
  trimSettledHistory,
  type BalanceExplanation,
} from "../balance-explanation";
import type { DebtExplanation } from "../ai-debt-explanation";

function debt(overrides: Partial<DebtExplanation> = {}): DebtExplanation {
  return {
    groupId: 7,
    groupName: "Eaters",
    currency: "USD",
    viewerId: 1,
    counterpartyId: 2,
    counterpartyName: "Maya",
    direction: "viewer_owes_counterparty",
    canonicalTransferCents: 1800,
    canonicalSignedCents: -1800,
    viewerGroupNetCents: -1800,
    counterpartyGroupNetCents: 1800,
    directBilateralNetCents: -1800,
    nettingDeltaCents: 0,
    driftCents: 0,
    incompleteAttribution: false,
    partialCoverage: false,
    coverage: { expensesListed: 0, expensesTotal: 0 },
    attributionDisclosures: [],
    roundingNote: null,
    expenses: [],
    repayments: [],
    adjustments: [],
    viewerLedger: {
      paidCents: 0,
      shareCents: 0,
      paymentNetCents: 0,
      adjustmentNetCents: 0,
      explainedNetCents: 0,
      expenses: [],
      payments: [],
      adjustments: [],
    },
    links: [],
    ...overrides,
  };
}

const names = new Map<number, string>([[1, "Ada"], [2, "Maya"], [3, "Cy"]]);

function sum(explanation: BalanceExplanation): number {
  return explanation.entries.reduce((total, entry) => total + entry.signedCents, 0);
}

describe("group balance explanation entries", () => {
  beforeEach(() => {
    db.sql.mockReset();
    computeCanonicalDebtExplanation.mockReset();
  });

  it("reconciles a bilateral expense and a partial payment to the displayed debt", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [{
        id: 5,
        title: "Tasty Pot",
        date: "2026-12-01",
        payerId: 2,
        convertedCents: 4800,
        viewerShareCents: 2400,
        counterpartyShareCents: 0,
        rounded: false,
      }],
      repayments: [{ id: 8, payerId: 1, recipientId: 2, convertedCents: 600, date: "2026-12-02" }],
    }), names);

    expect(result.entries.map((entry) => entry.signedCents)).toEqual([-2400, 600]);
    expect(sum(result)).toBe(-1800);
    expect(result.entries[0]).toMatchObject({
      kind: "expense",
      title: "Tasty Pot",
      detail: "Maya paid $48.00",
      href: "/groups/7?expense=5",
    });
    expect(result.entries[1]).toMatchObject({
      kind: "repayment",
      title: "Payment",
      detail: "You paid Maya",
      href: "/groups/7?tab=balances&payment=8",
    });
    expect(result.canonicalSignedCents).toBe(-1800);
  });

  it("names the viewer in both sides of a payment detail", () => {
    const result = buildGroupBalanceExplanation(debt({
      repayments: [{ id: 8, payerId: 2, recipientId: 1, convertedCents: 600, date: "2026-12-02" }],
      canonicalSignedCents: -600,
      canonicalTransferCents: 600,
    }), names);

    expect(result.entries[0].detail).toBe("Maya paid you");
  });

  it("links a one-to-one adjustment to its group balance record", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [{
        id: 5,
        title: "Dinner",
        date: "2026-12-01",
        payerId: 1,
        convertedCents: 2000,
        viewerShareCents: 1000,
        counterpartyShareCents: 1000,
        rounded: false,
      }],
      adjustments: [{ id: 9, title: "Trip split", kind: "one_to_one", viewerCents: -1500, counterpartyCents: 1500 }],
      canonicalSignedCents: -500,
      canonicalTransferCents: 500,
      directBilateralNetCents: -500,
    }), names);

    expect(result.entries.find((entry) => entry.kind === "adjustment")).toMatchObject({
      id: 9,
      title: "Trip split",
      date: null,
      signedCents: -1500,
      detail: "Balance adjustment",
      href: "/groups/7?tab=balances&adjustment=9",
    });
    expect(sum(result)).toBe(-500);
  });

  it("adds a group simplification entry when other members move the net", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [{
        id: 5,
        title: "Shared dinner",
        date: "2026-12-01",
        payerId: 2,
        convertedCents: 3000,
        viewerShareCents: 1000,
        counterpartyShareCents: 1000,
        rounded: false,
      }],
      adjustments: [{ id: 10, title: "House kitty", kind: "multi_party", viewerCents: -800, counterpartyCents: 0 }],
      canonicalSignedCents: -1800,
      canonicalTransferCents: 1800,
      directBilateralNetCents: -1000,
      nettingDeltaCents: -800,
      attributionDisclosures: [
        "Balances in Eaters are simplified across all members, so this total also reflects other members' expenses and repayments.",
      ],
    }), names);

    expect(result.entries.find((entry) => entry.kind === "simplification")).toMatchObject({
      id: null,
      title: "Group simplification",
      signedCents: -800,
      detail: "Netted with other members in Eaters",
      href: "/groups/7?tab=balances",
    });
    expect(result.simplificationPath).toMatchObject({
      directBilateralNetCents: -1000,
      nettingDeltaCents: -800,
    });
    expect(sum(result)).toBe(-1800);
    expect(result.simplified).toBe(true);
  });

  it("refuses to return entries that do not reconcile", () => {
    expect(() => buildGroupBalanceExplanation(debt({ canonicalSignedCents: -900 }), names))
      .toThrow(/does not reconcile/);
  });
});

describe("direct balance explanation", () => {
  beforeEach(() => {
    db.sql.mockReset();
    computeCanonicalDebtExplanation.mockReset();
  });

  it("sums direct settlements in the requested currency", async () => {
    db.sql
      .mockResolvedValueOnce([{ id: "2", display_name: "Maya" }])
      .mockResolvedValueOnce([
        { id: "12", payer_id: "2", recipient_id: "1", converted_cents: "600", note: "Dinner", settled_date: "2026-12-01" },
        { id: "13", payer_id: "1", recipient_id: "2", converted_cents: "1500", note: "", settled_date: "2026-12-02" },
      ]);

    const result = await loadDirectBalanceExplanation({ viewerId: 1, friendId: 2, currency: "USD" });

    expect(result.scope).toBe("direct");
    expect(result.friendName).toBe("Maya");
    expect(result.entries.map((entry) => ({
      title: entry.title,
      signedCents: entry.signedCents,
      href: entry.href,
    }))).toEqual([
      { title: "Dinner", signedCents: -600, href: "/people/2" },
      { title: "Direct payment", signedCents: 1500, href: "/people/2" },
    ]);
    expect(result.canonicalSignedCents).toBe(900);
    expect(result.direction).toBe("counterparty_owes_viewer");
    expect(result.simplified).toBe(false);
    expect(result.disclosures).toEqual(["Only direct payments in USD are included."]);

    const settlementQuery = (db.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(settlementQuery).toContain("group_id IS NULL");
    expect(db.sql.mock.calls[1].slice(1)).toContain("USD");
  });

  it("rejects a stranger who is not visible through friendship or a shared group", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(loadDirectBalanceExplanation({ viewerId: 1, friendId: 2, currency: "USD" }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe("group balance explanation authorization", () => {
  beforeEach(() => {
    db.sql.mockReset();
    computeCanonicalDebtExplanation.mockReset();
  });

  it("rejects a viewer who is not a group member", async () => {
    db.sql.mockResolvedValueOnce([{ name: "Eaters", currency: "USD", viewer_member: false, friend_member: true }]);
    await expect(loadGroupBalanceExplanation({ viewerId: 1, friendId: 2, groupId: 7 }))
      .rejects.toMatchObject({ status: 403 });
    expect(computeCanonicalDebtExplanation).not.toHaveBeenCalled();
  });

  it("rejects a counterparty who is not a group member", async () => {
    db.sql.mockResolvedValueOnce([{ name: "Eaters", currency: "USD", viewer_member: true, friend_member: false }]);
    await expect(loadGroupBalanceExplanation({ viewerId: 1, friendId: 2, groupId: 7 }))
      .rejects.toMatchObject({ status: 404 });
    expect(computeCanonicalDebtExplanation).not.toHaveBeenCalled();
  });
});

describe("related group activity entries", () => {
  it("lists up to five recent expenses and payments involving the viewer", () => {
    const entries = buildRelatedBalanceEntries({
      groupId: 7,
      viewerId: 1,
      currency: "USD",
      names,
      expenses: [
        { id: 5, title: "Shared dinner", date: "2026-12-01", payerId: 2, convertedCents: 3000, viewerShareCents: 1000 },
        { id: 6, title: "You paid", date: "2026-12-01", payerId: 1, convertedCents: 2000, viewerShareCents: 500 },
        { id: 7, title: "Older dinner", date: "2026-11-20", payerId: 1, convertedCents: 1000, viewerShareCents: 1000 },
        { id: 9, title: "Even older", date: "2026-11-10", payerId: 2, convertedCents: 500, viewerShareCents: 200 },
        { id: 10, title: "Oldest", date: "2026-11-01", payerId: 1, convertedCents: 400, viewerShareCents: 100 },
        { id: 11, title: "Too old", date: "2026-10-01", payerId: 2, convertedCents: 100, viewerShareCents: 50 },
      ],
      repayments: [{ id: 8, payerId: 1, recipientId: 2, convertedCents: 600, date: "2026-12-02" }],
    });

    expect(entries).toHaveLength(5);
    expect(entries[0]).toMatchObject({
      kind: "repayment",
      id: 8,
      signedCents: 600,
      detail: "You paid Maya",
      href: "/groups/7?tab=balances&payment=8",
    });
    expect(entries.find((entry) => entry.id === 5)).toMatchObject({
      kind: "expense",
      signedCents: -1000,
      detail: "Maya paid $30.00",
      href: "/groups/7?expense=5",
    });
    expect(entries.find((entry) => entry.id === 6)).toMatchObject({
      kind: "expense",
      signedCents: 1500,
      detail: "You paid $20.00",
      href: "/groups/7?expense=6",
    });
    expect(entries.map((entry) => entry.id)).not.toContain(11);
  });
});

describe("simplified group explanation related activity", () => {
  beforeEach(() => {
    db.sql.mockReset();
    computeCanonicalDebtExplanation.mockReset();
  });

  it("loads viewer activity strictly inside the requested group", async () => {
    computeCanonicalDebtExplanation.mockResolvedValue(debt({
      expenses: [{
        id: 5,
        title: "Shared dinner",
        date: "2026-12-01",
        payerId: 2,
        convertedCents: 3000,
        viewerShareCents: 1000,
        counterpartyShareCents: 1000,
        rounded: false,
      }],
      adjustments: [{ id: 10, title: "House kitty", kind: "multi_party", viewerCents: -800, counterpartyCents: 0 }],
      canonicalSignedCents: -1800,
      canonicalTransferCents: 1800,
      directBilateralNetCents: -1000,
      nettingDeltaCents: -800,
    }));
    db.sql
      .mockResolvedValueOnce([{ name: "Eaters", currency: "USD", viewer_member: true, friend_member: true }])
      .mockResolvedValueOnce([
        { id: "5", title: "Shared dinner", amount_cents: "3000", converted_cents: "3000", currency: "USD", expense_date: "2026-12-01", payer_id: "2", user_id: "1", share_cents: "1000" },
        { id: "5", title: "Shared dinner", amount_cents: "3000", converted_cents: "3000", currency: "USD", expense_date: "2026-12-01", payer_id: "2", user_id: "2", share_cents: "1000" },
      ])
      .mockResolvedValueOnce([
        { id: "8", payer_id: "1", recipient_id: "2", converted_cents: "600", settled_date: "2026-12-02" },
      ])
      .mockResolvedValueOnce([
        { id: "1", display_name: "Ada" },
        { id: "2", display_name: "Maya" },
      ]);

    const result = await loadGroupBalanceExplanation({ viewerId: 1, friendId: 2, groupId: 7 });

    expect(result.relatedEntries).toEqual([
      expect.objectContaining({
        kind: "repayment",
        id: 8,
        signedCents: 600,
        detail: "You paid Maya",
        href: "/groups/7?tab=balances&payment=8",
      }),
      expect.objectContaining({
        kind: "expense",
        id: 5,
        signedCents: -1000,
        detail: "Maya paid $30.00",
        href: "/groups/7?expense=5",
      }),
    ]);
    expect(result.entries.map((entry) => entry.kind)).toEqual(["expense", "simplification"]);
    expect(result.entries.reduce((total, entry) => total + entry.signedCents, 0)).toBe(-1800);
    expect(result.entries.find((entry) => entry.kind === "simplification")).toMatchObject({
      detail: "Netted with other members in Eaters",
    });
    expect(result.entries.reduce((total, entry) => total + entry.signedCents, 0)).toBe(result.canonicalSignedCents);

    const expenseQuery = (db.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(expenseQuery).toContain("e.group_id");
    expect(db.sql.mock.calls[1].slice(1)).toEqual(expect.arrayContaining([7, 1]));
    const settlementQuery = (db.sql.mock.calls[2][0] as TemplateStringsArray).join("?");
    expect(settlementQuery).toContain("group_id");
    expect(db.sql.mock.calls[2].slice(1)).toContain(7);
  });

  it("does not read extra activity when the balance is not simplified", async () => {
    computeCanonicalDebtExplanation.mockResolvedValue(debt({
      direction: "settled",
      canonicalSignedCents: 0,
      canonicalTransferCents: 0,
    }));
    db.sql
      .mockResolvedValueOnce([{ name: "Eaters", currency: "USD", viewer_member: true, friend_member: true }])
      .mockResolvedValueOnce([{ id: "1", display_name: "Ada" }]);

    const result = await loadGroupBalanceExplanation({ viewerId: 1, friendId: 2, groupId: 7 });

    expect(result.relatedEntries).toBeUndefined();
    expect(db.sql).toHaveBeenCalledTimes(2);
  });
});

describe("settled history trimming", () => {
  it("trims everything up to and including the most recent $0.00 running balance", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [
        { id: 1, title: "Old brunch", date: "2026-10-01", payerId: 2, convertedCents: 4000, viewerShareCents: 2000, counterpartyShareCents: 2000, rounded: false },
        { id: 2, title: "New ramen", date: "2026-12-01", payerId: 2, convertedCents: 3600, viewerShareCents: 1800, counterpartyShareCents: 1800, rounded: false },
      ],
      repayments: [
        { id: 10, payerId: 1, recipientId: 2, convertedCents: 2000, date: "2026-10-05" },
      ],
      canonicalSignedCents: -1800,
      canonicalTransferCents: 1800,
      directBilateralNetCents: -1800,
    }), names);

    expect(result.entries.map((entry) => entry.title)).toEqual(["New ramen"]);
    expect(result.earlierEntries?.map((entry) => entry.title)).toEqual(["Old brunch", "Payment"]);
    expect(sum(result)).toBe(-1800);
  });

  it("summarizes long partial-payoff history through the latest repayment into a single carry-forward line", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [
        { id: 1, title: "Dinner 1", date: "2026-10-01", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
        { id: 2, title: "Dinner 2", date: "2026-10-05", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
        { id: 3, title: "Dinner 3", date: "2026-10-10", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
        { id: 4, title: "Dinner 4", date: "2026-10-15", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
        { id: 5, title: "Dinner 5", date: "2026-10-20", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
        { id: 6, title: "Recent sushi", date: "2026-12-01", payerId: 2, convertedCents: 3000, viewerShareCents: 1500, counterpartyShareCents: 1500, rounded: false },
      ],
      repayments: [
        { id: 20, payerId: 1, recipientId: 2, convertedCents: 4200, date: "2026-11-01" },
      ],
      canonicalSignedCents: -2300,
      canonicalTransferCents: 2300,
      directBilateralNetCents: -2300,
    }), names);

    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]).toMatchObject({
      kind: "carry_forward",
      title: "Earlier balance (6 items)",
      date: "2026-11-01",
      signedCents: -800,
    });
    expect(result.entries[1]).toMatchObject({
      kind: "expense",
      title: "Recent sushi",
      signedCents: -1500,
    });
    expect(result.earlierEntries).toHaveLength(6);
    expect(sum(result)).toBe(-2300);
  });

  it("preserves exact group simplification reconciliation after trimming settled history", () => {
    const result = buildGroupBalanceExplanation(debt({
      expenses: [
        { id: 1, title: "Old coffee", date: "2026-10-01", payerId: 2, convertedCents: 1000, viewerShareCents: 500, counterpartyShareCents: 500, rounded: false },
        { id: 2, title: "Recent dinner", date: "2026-12-01", payerId: 2, convertedCents: 2000, viewerShareCents: 1000, counterpartyShareCents: 1000, rounded: false },
      ],
      repayments: [
        { id: 10, payerId: 1, recipientId: 2, convertedCents: 500, date: "2026-10-02" },
      ],
      canonicalSignedCents: -1800,
      canonicalTransferCents: 1800,
      directBilateralNetCents: -1000,
      nettingDeltaCents: -800,
    }), names);

    expect(result.entries.map((entry) => entry.kind)).toEqual(["expense", "simplification"]);
    expect(result.earlierEntries).toHaveLength(2);
    expect(sum(result)).toBe(-1800);
  });

  it("keeps short unsettled history untouched", () => {
    const trimmed = trimSettledHistory([
      { kind: "expense", id: 1, title: "Lunch", date: "2026-12-01", signedCents: -1200, detail: "", href: null },
      { kind: "repayment", id: 2, title: "Payment", date: "2026-12-02", signedCents: 500, detail: "", href: null },
    ]);
    expect(trimmed.active).toHaveLength(2);
    expect(trimmed.earlier).toHaveLength(0);
  });
});

describe("batched balance explanation rows", () => {
  it("reconciles the same bilateral entries from one batched read", () => {
    const result = groupExplanationFromRows(1, 2, 7, [
      [{ name: "Eaters", currency: "USD", viewer_member: true, friend_member: true }],
      [
        { user_id: "1", display_name: "Ada", net_cents: "-1800" },
        { user_id: "2", display_name: "Maya", net_cents: "1800" },
      ],
      [
        {
          id: "5", title: "Tasty Pot", amount_cents: "4800", converted_cents: "4800",
          currency: "USD", expense_date: "2026-12-01", payer_id: "2", split_method: "equal",
          user_id: "1", share_cents: "2400", total_count: "1",
        },
        {
          id: "5", title: "Tasty Pot", amount_cents: "4800", converted_cents: "4800",
          currency: "USD", expense_date: "2026-12-01", payer_id: "2", split_method: "equal",
          user_id: "2", share_cents: "2400", total_count: "1",
        },
      ],
      [{ id: "8", payer_id: "1", recipient_id: "2", converted_cents: "600", settled_date: "2026-12-02" }],
      [],
      [],
      [],
      [{ id: "1", display_name: "Ada" }, { id: "2", display_name: "Maya" }],
    ]);

    expect(result.entries.map((entry) => entry.signedCents)).toEqual([-2400, 600]);
    expect(result.entries[0]).toMatchObject({
      kind: "expense",
      title: "Tasty Pot",
      detail: "Maya paid $48.00",
      href: "/groups/7?expense=5",
    });
    expect(result.canonicalSignedCents).toBe(-1800);
    expect(result.entries.reduce((sum, entry) => sum + entry.signedCents, 0)).toBe(-1800);
  });
});
