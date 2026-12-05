import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ sql: vi.fn() }));
const balancesMock = vi.hoisted(() => vi.fn());

vi.mock("../db", () => ({ sql: db.sql }));
vi.mock("../balances", () => ({ groupBalances: balancesMock }));

import {
  classifyDebtIntent,
  computeCanonicalDebtExplanation,
  convertExpenseShares,
  formatCanonicalDebtExplanation,
  inferTopic,
  matchMemberIds,
  resolveDebtContext,
  validateDebtLeadIn,
  type DebtExplanation,
} from "../ai-debt-explanation";

const members = [
  { id: 1, displayName: "Ada", username: "ada" },
  { id: 2, displayName: "Ben", username: "ben" },
  { id: 3, displayName: "Cy", username: "cy" },
];

const base = {
  viewerId: 1,
  groupName: "Eaters",
  members,
  lastTopic: null,
  lastCounterpartyUserId: null,
  hasReceiptImages: false,
};

describe("debt intent classification", () => {
  it.each([
    "Why do I owe Ben?",
    "why do i owe ben",
    "How much do I owe Ben?",
    "why does Ben owe me?",
    "break down my balance with Ben",
    "explain my balance with Ben",
  ])("recognizes a debt question: %s", (text) => {
    const intent = classifyDebtIntent({ ...base, text });
    expect(intent.kind).toBe("debt_query");
    if (intent.kind === "debt_query") {
      expect(intent.targetUserId).toBe(2);
      expect(intent.ambiguousMemberIds).toEqual([]);
    }
  });

  it("reports an ambiguous counterparty without guessing", () => {
    const intent = classifyDebtIntent({ ...base, text: "Why do I owe Ben and Cy?" });
    expect(intent).toEqual({
      kind: "debt_query",
      targetUserId: null,
      ambiguousMemberIds: [2, 3],
      fromShorthand: false,
    });
  });

  it("asks for a counterparty when a balance question names nobody", () => {
    const intent = classifyDebtIntent({ ...base, text: "Explain my balance" });
    expect(intent).toEqual({ kind: "debt_query", targetUserId: null, ambiguousMemberIds: [], fromShorthand: false });
  });

  it("resolves shorthand follow-ups against the protected counterparty", () => {
    const intent = classifyDebtIntent({
      ...base,
      text: "why?",
      lastTopic: "debt_explanation",
      lastCounterpartyUserId: 2,
    });
    expect(intent).toEqual({ kind: "debt_query", targetUserId: 2, ambiguousMemberIds: [], fromShorthand: true });
  });

  it("resolves a shorthand that names a new member", () => {
    const intent = classifyDebtIntent({
      ...base,
      text: "what about Cy?",
      lastTopic: "debt_explanation",
      lastCounterpartyUserId: 2,
    });
    expect(intent).toEqual({ kind: "debt_query", targetUserId: 3, ambiguousMemberIds: [], fromShorthand: true });
  });

  it("drops a stored counterparty who left the group", () => {
    const intent = classifyDebtIntent({
      ...base,
      members: members.filter((member) => member.id !== 2),
      text: "why?",
      lastTopic: "debt_explanation",
      lastCounterpartyUserId: 2,
    });
    expect(intent).toEqual({ kind: "debt_query", targetUserId: null, ambiguousMemberIds: [], fromShorthand: true });
  });

  it.each([
    "Why do I owe Ben across all groups?",
    "Show my balances in other groups",
    "Why do I owe Ben in Tokyo Trip?",
    "explain my balance outside Eaters",
  ])("denies cross-group requests: %s", (text) => {
    const intent = classifyDebtIntent({ ...base, text });
    expect(intent.kind).toBe("cross_group_denied");
  });

  it("keeps questions about this group", () => {
    expect(classifyDebtIntent({ ...base, text: "Why do I owe Ben in Eaters?" }).kind).toBe("debt_query");
  });

  it.each([
    "Why do I owe Bob from Friday?",
    "Tell me about Alice's balance",
    "Why do I owe money for Alice?",
    "Why do I owe Ben in March?",
  ])("does not mistake a person, weekday, or month for another group: %s", (text) => {
    expect(classifyDebtIntent({ ...base, text }).kind).not.toBe("cross_group_denied");
  });

  it("does not treat a member name after a preposition as another group", () => {
    const named = [...members, { id: 4, displayName: "Paris", username: "paris" }];
    const intent = classifyDebtIntent({ ...base, members: named, text: "Why do I owe Ben in Paris?" });
    expect(intent.kind).toBe("debt_query");
    expect(intent.kind === "debt_query" ? intent.ambiguousMemberIds : []).toEqual([2, 4]);
  });

  it.each([
    "Why do I owe Alice in Weekend Trip?",
    "Why do I owe Ben in Tokyo Trip group?",
    "Show me the Tokyo Trip group balance",
  ])("still denies explicit other-group requests: %s", (text) => {
    expect(classifyDebtIntent({ ...base, text }).kind).toBe("cross_group_denied");
  });

  it("leaves receipt and expense-entry messages alone", () => {
    expect(classifyDebtIntent({ ...base, text: "Why do I owe Ben?", hasReceiptImages: true }).kind).toBe("none");
    expect(classifyDebtIntent({ ...base, text: "I paid $20 for lunch with Ben" }).kind).toBe("none");
    expect(classifyDebtIntent({ ...base, text: "actually Ben paid" }).kind).toBe("none");
  });
});

describe("recent-first debt context", () => {
  const context = { members, viewerId: 1, fallbackTopic: "debt_explanation" as const };

  it("prefers a counterparty named in the latest history over the stored one", () => {
    expect(
      resolveDebtContext({
        ...context,
        userBodies: ["Why do I owe Cy?", "Why do I owe Ben?"],
        fallbackCounterpartyUserId: 2,
      })
    ).toEqual({ lastTopic: "debt_explanation", lastCounterpartyUserId: 3 });
  });

  it("falls back to the stored counterparty when recent messages name nobody", () => {
    expect(
      resolveDebtContext({
        ...context,
        userBodies: ["Break that down"],
        fallbackCounterpartyUserId: 2,
      })
    ).toEqual({ lastTopic: "debt_explanation", lastCounterpartyUserId: 2 });
  });

  it("drops a stored counterparty who left the group", () => {
    expect(
      resolveDebtContext({
        ...context,
        members: members.filter((member) => member.id !== 2),
        userBodies: ["How much now?"],
        fallbackCounterpartyUserId: 2,
      }).lastCounterpartyUserId
    ).toBeNull();
  });

  it("does not reuse a stored counterparty when the latest message is ambiguous", () => {
    expect(
      resolveDebtContext({
        ...context,
        userBodies: ["Ben and Cy?"],
        fallbackCounterpartyUserId: 2,
      }).lastCounterpartyUserId
    ).toBeNull();
  });

  it("infers the topic from recent messages before falling back", () => {
    expect(
      resolveDebtContext({
        ...context,
        userBodies: ["I paid $20 for lunch"],
        fallbackCounterpartyUserId: 2,
      }).lastTopic
    ).toBe("expense_entry");
  });
});

describe("topic and member matching", () => {
  it("infers the active topic from user text", () => {
    expect(inferTopic("Why do I owe Ben?")).toBe("debt_explanation");
    expect(inferTopic("I paid $20 for lunch")).toBe("expense_entry");
    expect(inferTopic("hello there")).toBe("general");
  });

  it("matches members by name or username and excludes the viewer", () => {
    expect(matchMemberIds("Ada and Ben and cy", members, 1)).toEqual([2, 3]);
  });
});

describe("exact converted shares", () => {
  it("passes through same-currency two-decimal shares", () => {
    const converted = convertExpenseShares({
      amountCents: 1000,
      convertedCents: 1000,
      currency: "USD",
      shares: [{ userId: 1, shareCents: 334 }, { userId: 2, shareCents: 333 }, { userId: 3, shareCents: 333 }],
    });
    expect([...converted.entries()]).toEqual([
      [1, { cents: 334, rounded: false }],
      [2, { cents: 333, rounded: false }],
      [3, { cents: 333, rounded: false }],
    ]);
  });

  it("distributes a foreign-currency remainder by largest remainder", () => {
    const converted = convertExpenseShares({
      amountCents: 1000,
      convertedCents: 920,
      currency: "EUR",
      shares: [{ userId: 1, shareCents: 334 }, { userId: 2, shareCents: 333 }, { userId: 3, shareCents: 333 }],
    });
    expect(converted.get(1)).toEqual({ cents: 307, rounded: true });
    expect(converted.get(2)).toEqual({ cents: 307, rounded: true });
    expect(converted.get(3)).toEqual({ cents: 306, rounded: true });
    expect([...converted.values()].reduce((sum, share) => sum + share.cents, 0)).toBe(920);
  });

  it("keeps zero-decimal currencies in whole units", () => {
    const converted = convertExpenseShares({
      amountCents: 1000,
      convertedCents: 1000,
      currency: "JPY",
      shares: [{ userId: 1, shareCents: 334 }, { userId: 2, shareCents: 333 }, { userId: 3, shareCents: 333 }],
    });
    expect([...converted.values()].map((share) => share.cents)).toEqual([400, 300, 300]);
    expect([...converted.values()].reduce((sum, share) => sum + share.cents, 0)).toBe(1000);
  });
});

function explanation(overrides: Partial<DebtExplanation> = {}): DebtExplanation {
  return {
    groupId: 7,
    groupName: "Eaters",
    currency: "USD",
    viewerId: 1,
    counterpartyId: 2,
    counterpartyName: "Ben",
    direction: "viewer_owes_counterparty",
    canonicalTransferCents: 1234,
    canonicalSignedCents: -1234,
    viewerGroupNetCents: -1234,
    counterpartyGroupNetCents: 1234,
    directBilateralNetCents: -1000,
    nettingDeltaCents: -234,
    driftCents: 0,
    incompleteAttribution: true,
    attributionDisclosures: ["Balances in Eaters are simplified across all members."],
    roundingNote: null,
    expenses: [],
    repayments: [],
    adjustments: [],
    links: [{ kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5 }],
    ...overrides,
  };
}

describe("canonical explanation formatting and lead-in validation", () => {
  it("states the exact direction and amount", () => {
    const text = formatCanonicalDebtExplanation(explanation());
    expect(text).toContain("You owe Ben $12.34 in Eaters.");
    expect(text).toContain("Only Eaters's ledger is included");
  });

  it("renders every repayment with payer, recipient, amount, and date", () => {
    const text = formatCanonicalDebtExplanation(explanation({
      repayments: [{ id: 8, payerId: 1, recipientId: 2, convertedCents: 250, date: "2026-12-02" }],
    }));
    expect(text).toContain("you paid Ben $2.50 on 2026-12-02.");
  });

  it("renders a one-to-one adjustment with its exact amount and direction", () => {
    const text = formatCanonicalDebtExplanation(explanation({
      adjustments: [{ id: 8, title: "Trip split", kind: "one_to_one", viewerCents: -300, counterpartyCents: 300 }],
    }));
    expect(text).toContain("- Trip split (between you two): you owed Ben $3.00.");
  });

  it("renders a one-to-one adjustment that favors the viewer", () => {
    const text = formatCanonicalDebtExplanation(explanation({
      adjustments: [{ id: 8, title: "Trip split", kind: "one_to_one", viewerCents: 300, counterpartyCents: -300 }],
    }));
    expect(text).toContain("- Trip split (between you two): Ben owed you $3.00.");
  });

  it("accepts a short non-financial lead-in", () => {
    expect(validateDebtLeadIn("Sure, here is the current breakdown.")).toBe(true);
    expect(validateDebtLeadIn("Let me check the group ledger for you.")).toBe(true);
  });

  it.each([
    ["numbers", "You owe Ben 12 dollars."],
    ["currency symbols", "You owe Ben $12.34."],
    ["links", "See /groups/7?expense=5 for the details."],
    ["urls", "See https://example.com for the details."],
    ["direction claims", "Ben owes you the difference."],
    ["ledger terms", "After netting, here is the total."],
    ["multiple lines", "Sure.\nHere is the breakdown."],
    ["length", "Here is a very long conversational lead-in that keeps going past the allowed budget of one hundred and forty characters in total."],
  ])("rejects a lead-in with %s", (_label, reply) => {
    expect(validateDebtLeadIn(reply)).toBe(false);
  });

  it("rejects an empty lead-in", () => {
    expect(validateDebtLeadIn("   ")).toBe(false);
  });
});

describe("canonical computation details", () => {
  beforeEach(() => {
    db.sql.mockReset();
    balancesMock.mockReset();
  });

  function expenseRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 5,
      title: "Dinner",
      amount_cents: 1000,
      converted_cents: 1000,
      currency: "USD",
      expense_date: "2026-12-01",
      payer_id: 1,
      split_method: "equal",
      user_id: 1,
      share_cents: 500,
      ...overrides,
    };
  }

  it("counts a one-to-one adjustment in the bilateral net", async () => {
    balancesMock.mockResolvedValue([
      { userId: 1, displayName: "Ada", netCents: 300 },
      { userId: 2, displayName: "Ben", netCents: -300 },
    ]);
    db.sql
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { id: 8, title: "Adjustment", side: "owes", user_id: 2, share_cents: 300 },
        { id: 8, title: "Adjustment", side: "receives", user_id: 1, share_cents: 300 },
      ]);
    const result = await computeCanonicalDebtExplanation({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    expect(result.direction).toBe("counterparty_owes_viewer");
    expect(result.canonicalTransferCents).toBe(300);
    expect(result.directBilateralNetCents).toBe(300);
    expect(result.nettingDeltaCents).toBe(0);
    expect(result.adjustments).toEqual([
      { id: 8, title: "Adjustment", kind: "one_to_one", viewerCents: 300, counterpartyCents: -300 },
    ]);
    const adjustmentLink = result.links.find((link) => link.kind === "adjustment");
    expect(adjustmentLink).toEqual({
      kind: "adjustment",
      label: "Adjustment: Adjustment",
      href: "/groups/7?tab=balances&adjustment=8",
      recordId: 8,
    });
    expect(result.links.find((link) => link.kind === "balances")?.href).toBe("/groups/7?tab=balances");
  });

  it("requires ordinary visibility on every evidence lookup", async () => {
    balancesMock.mockResolvedValue([
      { userId: 1, displayName: "Ada", netCents: 0 },
      { userId: 2, displayName: "Ben", netCents: 0 },
    ]);
    db.sql.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await computeCanonicalDebtExplanation({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    expect(db.sql).toHaveBeenCalledTimes(3);
    for (const call of db.sql.mock.calls) {
      const statement = (call[0] as TemplateStringsArray).join("?");
      expect(statement).toContain("group_members");
      expect(call.slice(1)).toContain(1);
    }
  });

  it("gives every repayment link its concrete record id", async () => {
    balancesMock.mockResolvedValue([
      { userId: 1, displayName: "Ada", netCents: 0 },
      { userId: 2, displayName: "Ben", netCents: 0 },
    ]);
    db.sql
      .mockResolvedValueOnce([
        {
          id: 5, title: "Dinner", amount_cents: 1000, converted_cents: 1000, currency: "USD",
          expense_date: "2026-12-01", payer_id: 1, split_method: "equal", user_id: 1, share_cents: 500,
        },
        {
          id: 5, title: "Dinner", amount_cents: 1000, converted_cents: 1000, currency: "USD",
          expense_date: "2026-12-01", payer_id: 1, split_method: "equal", user_id: 2, share_cents: 500,
        },
      ])
      .mockResolvedValueOnce([
        { id: 8, payer_id: 1, recipient_id: 2, converted_cents: 250, settled_date: "2026-12-02" },
        { id: 9, payer_id: 2, recipient_id: 1, converted_cents: 100, settled_date: "2026-12-02" },
      ])
      .mockResolvedValueOnce([]);
    const result = await computeCanonicalDebtExplanation({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    const repaymentLinks = result.links.filter((link) => link.kind === "repayment");
    expect(repaymentLinks.map((link) => link.recordId)).toEqual([8, 9]);
    expect(repaymentLinks.map((link) => link.href)).toEqual([
      "/groups/7?tab=balances&payment=8",
      "/groups/7?tab=balances&payment=9",
    ]);
    expect(result.links.find((link) => link.kind === "expense")?.href).toBe("/groups/7?expense=5");
    expect(result.links.find((link) => link.kind === "balances")?.href).toBe("/groups/7?tab=balances");
    expect(result.links.filter((link) => link.recordId === null).map((link) => link.kind)).toEqual(["balances"]);
  });

  it("flags an equal split that rounded cents", async () => {
    balancesMock.mockResolvedValue([
      { userId: 1, displayName: "Ada", netCents: 333 },
      { userId: 2, displayName: "Ben", netCents: -333 },
      { userId: 3, displayName: "Cy", netCents: 0 },
    ]);
    db.sql
      .mockResolvedValueOnce([
        expenseRow({ user_id: 1, share_cents: 334 }),
        expenseRow({ user_id: 2, share_cents: 333 }),
        expenseRow({ user_id: 3, share_cents: 333 }),
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const result = await computeCanonicalDebtExplanation({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    expect(result.expenses[0].rounded).toBe(true);
    expect(result.roundingNote).toContain("Dinner");
    expect(result.attributionDisclosures.join(" ")).toContain("largest remainder");
  });

  it("does not flag an exact split with uneven shares", async () => {
    balancesMock.mockResolvedValue([
      { userId: 1, displayName: "Ada", netCents: 400 },
      { userId: 2, displayName: "Ben", netCents: -400 },
    ]);
    db.sql
      .mockResolvedValueOnce([
        expenseRow({ split_method: "exact", user_id: 1, share_cents: 600 }),
        expenseRow({ split_method: "exact", user_id: 2, share_cents: 400 }),
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const result = await computeCanonicalDebtExplanation({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    expect(result.expenses[0].rounded).toBe(false);
    expect(result.roundingNote).toBeNull();
  });
});
