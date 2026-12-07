import { describe, expect, it } from "vitest";
import { activityActionText, activityAfterActor, activityChanges, activityData } from "../activity";

describe("activityActionText", () => {
  it("renders a recorded single change as a full sentence", () => {
    const data = {
      actionText: 'edited "Dinner" ($38.50)',
      changes: [
        { field: "amount", fromCents: 4200, toCents: 3850, fromCurrency: "USD", toCurrency: "USD" },
      ],
    };
    expect(activityActionText({ summary: "Matthew edited", actorName: "Matthew", data })).toBe(
      "changed the amount from $42.00 to $38.50"
    );
  });

  it("collapses several changes to one line with a count", () => {
    const data = {
      actionText: 'edited "Dinner" ($38.50)',
      changes: [
        { field: "amount", fromCents: 4200, toCents: 3850, fromCurrency: "USD", toCurrency: "USD" },
        { field: "payer", from: "Matthew", to: "Sarah" },
        { field: "title", from: "Dinner", to: "Lunch" },
      ],
    };
    expect(activityActionText({ summary: "Matthew edited", actorName: "Matthew", data })).toBe(
      "changed the amount and 2 other things"
    );
  });

  it("falls back to the stored wording for rows written before diffs existed", () => {
    const data = { actionText: 'edited "Dinner" ($42.00)' };
    expect(activityActionText({ summary: "Matthew edited", actorName: "Matthew", data })).toBe(
      'edited "Dinner" ($42.00)'
    );
  });

  it("falls back to the summary when there is no data at all", () => {
    expect(activityActionText({ summary: "Matthew added an expense", actorName: "Matthew" })).toBe(
      "added an expense"
    );
  });

  it("does not crash on malformed or empty change data", () => {
    for (const data of [{ changes: null }, { changes: [] }, { changes: "nope" }, { changes: [null, 3] }]) {
      expect(() =>
        activityActionText({ summary: "Matthew edited", actorName: "Matthew", data })
      ).not.toThrow();
    }
    expect(
      activityActionText({ summary: "Matthew edited", actorName: "Matthew", data: { changes: [] } })
    ).toBe("edited");
  });

  it("writes no change detail when an edit changed nothing", () => {
    const json = activityData({}, 'edited "Dinner" ($42.00)');
    expect(activityChanges(JSON.parse(json))).toEqual([]);
    expect(
      activityActionText({ summary: "Matthew edited", actorName: "Matthew", data: JSON.parse(json) })
    ).toBe('edited "Dinner" ($42.00)');
  });

  it("round-trips changes through the stored json", () => {
    const changes = [{ field: "participantsRemoved", names: ["Sarah"] }];
    const parsed = JSON.parse(activityData({ changes }, "edited"));
    expect(activityChanges(parsed)).toEqual(changes);
    expect(activityActionText({ summary: "x", actorName: "Matthew", data: parsed })).toBe(
      "removed Sarah from the split"
    );
  });
});

describe("activityAfterActor", () => {
  const paid = "Alex paid Maya $5.00 (recorded offline)";
  const recorded = (over: {
    actorName?: string;
    actionText?: string;
    actorId?: number;
    viewerId?: number;
    viewerName?: string;
    payerId?: number | null;
    recipientId?: number | null;
  } = {}) => activityAfterActor({
    actorName: "Maya",
    actionText: paid,
    type: "settlement.recorded",
    payerId: 1,
    recipientId: 2,
    ...over,
  });

  it("names the payer once when they recorded their own payment", () => {
    expect(`Alex${recorded({ actorName: "Alex", actorId: 1, viewerId: 1, viewerName: "Alex" })}`).toBe(paid);
  });

  it("credits the viewer when the payer recorded it and the recipient is viewing", () => {
    expect(`Alex${recorded({ actorName: "Alex", actorId: 1, viewerId: 2, viewerName: "Maya" })}`).toBe(
      "Alex paid you $5.00 (recorded offline)"
    );
  });

  it("tells the payer they paid when the recipient recorded it", () => {
    expect(recorded({ actorId: 2, viewerId: 1, viewerName: "Alex" })).toBe(
      " recorded that you paid Maya $5.00 offline"
    );
  });

  it("tells the recipient a payer paid them when the recipient recorded it", () => {
    expect(recorded({ actorId: 2, viewerId: 2, viewerName: "Maya" })).toBe(
      " recorded that Alex paid you $5.00 offline"
    );
  });

  it("names both parties for a third-party viewer with a duplicate display name", () => {
    expect(recorded({ actorId: 2, viewerId: 99, viewerName: "Alex" })).toBe(
      " recorded that Alex paid Maya $5.00 offline"
    );
  });

  it("names both parties for any other third-party viewer", () => {
    expect(recorded({ actorId: 2, viewerId: 3, viewerName: "Sam" })).toBe(
      " recorded that Alex paid Maya $5.00 offline"
    );
    expect(recorded({ actorId: 2, viewerId: 99, viewerName: "Alex" })).not.toMatch(/\byou\b|\byour\b/i);
  });

  it("uses ids for a third-party actor who is neither payer nor recipient", () => {
    expect(recorded({ actorName: "Sam", actorId: 3, viewerId: 1, viewerName: "Alex" })).toBe(
      " recorded that you paid Maya $5.00 offline"
    );
    expect(recorded({ actorName: "Sam", actorId: 3, viewerId: 3, viewerName: "Sam" })).toBe(
      " recorded that Alex paid Maya $5.00 offline"
    );
  });

  it("shows a self-recorded payment to the payer, recipient, and a duplicate-name viewer", () => {
    expect(recorded({ actorName: "Alex", actorId: 1, viewerId: 1, viewerName: "Alex" })).toBe(
      " paid Maya $5.00 (recorded offline)"
    );
    expect(recorded({ actorName: "Alex", actorId: 1, viewerId: 2, viewerName: "Maya" })).toBe(
      " paid you $5.00 (recorded offline)"
    );
    expect(recorded({ actorName: "Alex", actorId: 1, viewerId: 99, viewerName: "Alex" })).toBe(
      " paid Maya $5.00 (recorded offline)"
    );
  });

  it("uses a neutral factual fallback for legacy rows without payer and recipient ids", () => {
    const legacy = { actorName: "Maya", actionText: paid, type: "settlement.recorded" };
    for (const viewerId of [1, 99]) {
      const rest = activityAfterActor({ ...legacy, viewerId, viewerName: "Alex" });
      expect(rest).toBe(" recorded that Alex paid Maya $5.00 (recorded offline)");
      expect(rest).not.toMatch(/\byou\b|\byour\b/i);
    }
  });

  it("leaves other activity and older payment rows unchanged", () => {
    expect(activityAfterActor({ actorName: "Maya", actionText: "added an expense", type: "expense.added" })).toBe(" added an expense");
    expect(activityAfterActor({ actorName: "Maya", actionText: "paid Sam $5.00", type: "settlement.recorded" })).toBe(" paid Sam $5.00");
    expect(activityAfterActor({ actorName: "Maya", actionText: "added an expense" })).toBe(" added an expense");
  });
});
