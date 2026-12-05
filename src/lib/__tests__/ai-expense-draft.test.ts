import { describe, expect, it } from "vitest";
import {
  buildDraftPreview,
  coerceDraft,
  computeRoundingSummary,
  normalizeDraftInput,
  parseModelOutput,
  type AiDraftInput,
} from "../ai-expense-draft";

const members = new Set([1, 2, 3]);

function baseDraft(overrides: Partial<AiDraftInput> = {}): AiDraftInput {
  return {
    title: "Dinner",
    amountCents: 1001,
    currency: "USD",
    date: "2026-12-04",
    payerId: 1,
    categoryId: null,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }],
    ...overrides,
  };
}

function shareTuple(draft: AiDraftInput): [number, number][] {
  return [...buildDraftPreview(draft).computedShares].map((share) => [share.userId, share.shareCents]);
}

describe("draft coercion", () => {
  it("accepts a complete draft", () => {
    const result = coerceDraft(baseDraft());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft.amountCents).toBe(1001);
  });

  it.each([
    [{ ...baseDraft(), title: "" }, "title"],
    [{ ...baseDraft(), amountCents: 10.5 }, "cents"],
    [{ ...baseDraft(), date: "2026-02-31" }, "date"],
    [{ ...baseDraft(), currency: "XYZ" }, "currency"],
    [{ ...baseDraft(), participants: [] }, "participants"],
    [{ ...baseDraft(), splitMethod: "magic" }, "split method"],
  ])("rejects a malformed draft: %j", (raw, reason) => {
    const result = coerceDraft(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  });
});

describe("draft validation and integer math", () => {
  it("splits equally with the remainder assigned to the earliest participants", () => {
    const preview = buildDraftPreview(normalizeDraftInput(baseDraft(), members));
    expect(preview.computedShares).toEqual([
      { userId: 1, shareCents: 334 },
      { userId: 2, shareCents: 334 },
      { userId: 3, shareCents: 333 },
    ]);
    expect(preview.computedShares.reduce((sum, share) => sum + share.shareCents, 0)).toBe(1001);
    expect(preview.roundingSummary?.remainderUnits).toBe(2);
    expect(preview.roundingSummary?.recipients).toEqual([
      { userId: 1, extraUnits: 1, extraCents: 1 },
      { userId: 2, extraUnits: 1, extraCents: 1 },
    ]);
    expect(preview.roundingSummary?.note).toContain("$0.02");
  });

  it("accepts exact amounts only when they add up to the total", () => {
    const preview = buildDraftPreview(
      normalizeDraftInput(
        baseDraft({
          splitMethod: "exact",
          amountCents: 1000,
          participants: [
            { userId: 1, value: 250 },
            { userId: 2, value: 750 },
          ],
        }),
        members
      )
    );
    expect(preview.computedShares).toEqual([
      { userId: 1, shareCents: 250 },
      { userId: 2, shareCents: 750 },
    ]);
    expect(preview.roundingSummary).toBeNull();
    expect(() =>
      normalizeDraftInput(
        baseDraft({
          splitMethod: "exact",
          amountCents: 1000,
          participants: [
            { userId: 1, value: 250 },
            { userId: 2, value: 700 },
          ],
        }),
        members
      )
    ).toThrow(/add up to the total/);
  });

  it("splits percentages by largest remainder", () => {
    const draft = normalizeDraftInput(
      baseDraft({
        splitMethod: "percentage",
        amountCents: 1000,
        participants: [
          { userId: 1, value: 33.33 },
          { userId: 2, value: 33.33 },
          { userId: 3, value: 33.34 },
        ],
      }),
      members
    );
    expect(shareTuple(draft)).toEqual([
      [1, 333],
      [2, 333],
      [3, 334],
    ]);
    expect(computeRoundingSummary(draft)?.recipients).toEqual([{ userId: 3, extraUnits: 1, extraCents: 1 }]);
  });

  it("splits shares proportionally", () => {
    const draft = normalizeDraftInput(
      baseDraft({
        splitMethod: "shares",
        amountCents: 1000,
        participants: [
          { userId: 1, value: 1 },
          { userId: 2, value: 2 },
          { userId: 3, value: 3 },
        ],
      }),
      members
    );
    expect(shareTuple(draft)).toEqual([
      [1, 167],
      [2, 333],
      [3, 500],
    ]);
    expect(computeRoundingSummary(draft)?.recipients).toEqual([{ userId: 1, extraUnits: 1, extraCents: 1 }]);
  });

  it("computes itemized shares with tax and tip in integer cents", () => {
    const draft = normalizeDraftInput(
      baseDraft({
        splitMethod: "itemized",
        amountCents: 1650,
        participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }],
        items: [
          { name: "Pasta", amountCents: 600, participantIds: [1, 2, 3] },
          { name: "Wine", amountCents: 900, participantIds: [1, 2] },
        ],
        itemizedTaxCents: 100,
        itemizedTipCents: 50,
      }),
      members
    );
    const preview = buildDraftPreview(draft);
    expect(preview.computedShares).toEqual([
      { userId: 1, shareCents: 715 },
      { userId: 2, shareCents: 715 },
      { userId: 3, shareCents: 220 },
    ]);
    expect(preview.computedShares.reduce((sum, share) => sum + share.shareCents, 0)).toBe(1650);
    expect(preview.roundingSummary).toBeNull();
  });

  it("reports itemized rounding when an item cannot split evenly", () => {
    const draft = normalizeDraftInput(
      baseDraft({
        splitMethod: "itemized",
        amountCents: 1000,
        items: [{ name: "Pizza", amountCents: 1000, participantIds: [1, 2, 3] }],
      }),
      members
    );
    const preview = buildDraftPreview(draft);
    expect(preview.computedShares.map((share) => share.shareCents)).toEqual([334, 333, 333]);
    const rounding = computeRoundingSummary(draft);
    expect(rounding?.remainderUnits).toBe(1);
    expect(rounding?.recipients[0]).toEqual({ userId: 1, extraUnits: 1, extraCents: 1 });
  });

  it("rejects an itemized draft whose items plus tax and tip miss the total", () => {
    expect(() =>
      normalizeDraftInput(
        baseDraft({
          splitMethod: "itemized",
          amountCents: 1000,
          items: [{ name: "Pizza", amountCents: 1000, participantIds: [1, 2] }],
          itemizedTaxCents: 100,
        }),
        members
      )
    ).toThrow(/must add up to the total/);
  });

  it("rounds JPY in whole yen units", () => {
    const draft = normalizeDraftInput(baseDraft({ amountCents: 1000, currency: "JPY" }), members);
    expect(shareTuple(draft)).toEqual([
      [1, 400],
      [2, 300],
      [3, 300],
    ]);
    expect(computeRoundingSummary(draft)?.recipients).toEqual([{ userId: 1, extraUnits: 1, extraCents: 100 }]);
    expect(() => normalizeDraftInput(baseDraft({ amountCents: 1050, currency: "JPY" }), members))
      .toThrow(/whole units/);
  });

  it("rejects a sub-unit JPY preview instead of rounding silently", () => {
    expect(() => buildDraftPreview(baseDraft({ currency: "JPY", amountCents: 1050 })))
      .toThrow(/whole units/);
    expect(() =>
      buildDraftPreview(
        baseDraft({
          currency: "JPY",
          amountCents: 1050,
          splitMethod: "itemized",
          items: [{ name: "Ramen", amountCents: 1050, participantIds: [1, 2, 3] }],
        })
      )
    ).toThrow(/whole units/);
  });

  it("rejects unknown members, duplicates, and undeclared item participants", () => {
    expect(() =>
      normalizeDraftInput(baseDraft({ payerId: 9 }), members)
    ).toThrow(/payer is not in this group/);
    expect(() =>
      normalizeDraftInput(baseDraft({ participants: [{ userId: 1 }, { userId: 1 }] }), members)
    ).toThrow(/listed twice/);
    expect(() =>
      normalizeDraftInput(
        baseDraft({
          splitMethod: "itemized",
          amountCents: 1000,
          items: [{ name: "Pizza", amountCents: 1000, participantIds: [1, 2, 3] }],
          participants: [{ userId: 1 }, { userId: 2 }],
        }),
        members
      )
    ).toThrow(/not listed as a participant/);
  });
});

describe("model output parsing", () => {
  it("parses a fenced JSON reply", () => {
    const parsed = parseModelOutput(
      '```json\n{"reply":"Ready.","action":"propose_draft","draft":{"title":"Dinner","amountCents":4200}}\n```'
    );
    expect(parsed.action).toBe("propose_draft");
    expect(parsed.reply).toBe("Ready.");
    expect(parsed.draft).toEqual({ title: "Dinner", amountCents: 4200 });
  });

  it("keeps clarification questions", () => {
    const parsed = parseModelOutput('{"reply":"I need one detail.","action":"clarify","questions":["What was the total?","Who paid?"]}');
    expect(parsed.questions).toEqual(["What was the total?", "Who paid?"]);
  });

  it("falls back to a chat reply when the model returns prose", () => {
    const parsed = parseModelOutput("This receipt is too blurry to read.");
    expect(parsed.action).toBe("chat");
    expect(parsed.reply).toContain("too blurry");
    expect(parsed.draft).toBeNull();
  });

  it("falls back safely when the JSON is malformed", () => {
    const parsed = parseModelOutput('{"reply": "half", ');
    expect(parsed.action).toBe("chat");
    expect(parsed.reply.length).toBeGreaterThan(0);
  });
});
