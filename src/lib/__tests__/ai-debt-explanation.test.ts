import { describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ sql: vi.fn() }));

import {
  classifyDebtIntent,
  convertExpenseShares,
  formatCanonicalDebtExplanation,
  inferTopic,
  matchMemberIds,
  validateModelDebtReply,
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

  it("leaves receipt and expense-entry messages alone", () => {
    expect(classifyDebtIntent({ ...base, text: "Why do I owe Ben?", hasReceiptImages: true }).kind).toBe("none");
    expect(classifyDebtIntent({ ...base, text: "I paid $20 for lunch with Ben" }).kind).toBe("none");
    expect(classifyDebtIntent({ ...base, text: "actually Ben paid" }).kind).toBe("none");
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

describe("canonical explanation formatting and reply validation", () => {
  it("states the exact direction and amount", () => {
    const text = formatCanonicalDebtExplanation(explanation());
    expect(text).toContain("You owe Ben $12.34 in Eaters.");
    expect(text).toContain("Only Eaters's ledger is included");
  });

  it("accepts a reply with the canonical amount and disclosure", () => {
    expect(
      validateModelDebtReply("After group netting, you owe Ben $12.34 in Eaters.", explanation())
    ).toBe(true);
  });

  it("accepts a reply that links only to server-provided evidence", () => {
    expect(
      validateModelDebtReply(
        "After group netting, you owe Ben $12.34. See /groups/7?expense=5 for the dinner.",
        explanation()
      )
    ).toBe(true);
  });

  it("rejects a wrong amount", () => {
    expect(validateModelDebtReply("You owe Ben $10.00 after netting.", explanation())).toBe(false);
  });

  it("rejects a flipped direction", () => {
    expect(validateModelDebtReply("Ben owes you $12.34 after netting.", explanation())).toBe(false);
  });

  it("rejects an invented link", () => {
    expect(
      validateModelDebtReply("You owe Ben $12.34 after netting. See /groups/9?expense=5", explanation())
    ).toBe(false);
  });

  it("rejects a reply that hides the netting disclosure", () => {
    expect(validateModelDebtReply("You owe Ben $12.34.", explanation())).toBe(false);
    expect(
      validateModelDebtReply("You owe Ben $12.34.", explanation({ incompleteAttribution: false }))
    ).toBe(true);
  });
});
