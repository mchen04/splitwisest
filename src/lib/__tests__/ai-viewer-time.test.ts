import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sql: vi.fn(),
  parseDraftInput: vi.fn(),
  saveActiveDraft: vi.fn(),
  loadActiveDraft: vi.fn(),
  cancelDraftById: vi.fn(),
  friendObligations: vi.fn(),
  computeCanonicalDebtTrace: vi.fn(),
}));

vi.mock("../db", () => ({ sql: mocks.sql }));
vi.mock("../ai-expense-chat", () => ({
  parseDraftInput: mocks.parseDraftInput,
  saveActiveDraft: mocks.saveActiveDraft,
  loadActiveDraft: mocks.loadActiveDraft,
  cancelDraftById: mocks.cancelDraftById,
}));
vi.mock("../balances", () => ({ friendObligations: mocks.friendObligations }));
vi.mock("../ai-debt-explanation", () => ({ computeCanonicalDebtTrace: mocks.computeCanonicalDebtTrace }));

import { executeTool, type ToolContext } from "../ai-tools";
import { viewerTimeZone } from "../viewer-time";

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    viewerId: 1,
    groupId: 7,
    groupName: "Eaters",
    groupCurrency: "USD",
    conversationId: 4,
    memberIds: new Set([1, 2, 3]),
    memberNames: new Map([[1, "Mia"], [2, "Ben"], [3, "Cat"]]),
    categoryIds: new Set([5]),
    timeZone: "America/Los_Angeles",
    recheckAccess: vi.fn(async () => {}),
    getTurnSourceRefs: () => [],
    ...overrides,
  };
}

function messageRow(id: number): Record<string, unknown> {
  const day = id >= 21 ? 6 : id >= 16 ? 5 : id >= 11 ? 4 : id >= 6 ? 3 : 2;
  return {
    id,
    channel: "group",
    group_id: 7,
    group_name: "Eaters",
    sender_id: 2,
    sender_name: "Ben",
    body: `message ${id}`,
    date: `2026-12-0${day}T04:49:00.000000Z`,
    total_count: 25,
    friend_id: null,
    friend_name: null,
  };
}

function messageRows(from: number, to: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let id = from; id >= to; id--) rows.push(messageRow(id));
  return rows;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sql.mockResolvedValue([]);
  mocks.parseDraftInput.mockImplementation((raw: unknown) => raw);
  mocks.saveActiveDraft.mockResolvedValue(9);
  mocks.loadActiveDraft.mockResolvedValue(null);
});

describe("viewer time zone validation", () => {
  it("accepts an IANA name and falls back to UTC for invalid or oversized values", () => {
    expect(viewerTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(viewerTimeZone("UTC")).toBe("UTC");
    expect(viewerTimeZone("Not/AZone")).toBe("UTC");
    expect(viewerTimeZone("")).toBe("UTC");
    expect(viewerTimeZone(null)).toBe("UTC");
    expect(viewerTimeZone(undefined)).toBe("UTC");
    expect(viewerTimeZone("x".repeat(65))).toBe("UTC");
  });
});

describe("viewer-local record dates", () => {
  it("reports an activity on the viewer's local day and dates its link label the same way", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 61,
      group_id: 7,
      group_name: "Eaters",
      actor_id: 2,
      actor_name: "Ben",
      type: "expense.added",
      summary: "Ben added Coffee",
      summary_short: "Ben added Coffee",
      total_count: 1,
      date: "2026-12-06T04:49:00.000000Z",
    }]);
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "activity" }));
    expect(outcome.ok).toBe(true);
    const results = (outcome.result as { results: Record<string, unknown>[] }).results;
    expect(results[0].date).toBe("2026-12-05");
    expect(outcome.refs[0].label).toContain("Dec 5");
  });

  it("converts get_record timestamps to the viewer's local date and time", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 9,
      channel: "group",
      group_id: 7,
      group_name: "Eaters",
      sender_id: 2,
      sender_name: "Ben",
      body: "meet at the lighthouse cafe",
      created_at: "2026-12-06T04:49:00.000Z",
      friend_id: null,
      friend_name: null,
    }]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "message:9" }));
    expect(outcome.ok).toBe(true);
    const record = (outcome.result as { record: Record<string, unknown> }).record;
    expect(record.createdAt).toBe("2026-12-05 20:49:00 (America/Los_Angeles)");
  });
});

describe("message paging in a non-UTC time zone", () => {
  it("returns every row once, in order, and completes exhaustively after the last page", async () => {
    mocks.sql
      .mockResolvedValueOnce(messageRows(25, 16))
      .mockResolvedValueOnce(messageRows(15, 6))
      .mockResolvedValueOnce(messageRows(5, 1));
    const seen: number[] = [];
    const pageSizes: number[] = [];
    const pageDates: string[][] = [];
    let cursor: string | undefined;
    for (;;) {
      const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "message", limit: 10, after: cursor }));
      expect(outcome.ok).toBe(true);
      const result = outcome.result as {
        results: { ref: string; date: string }[];
        after: string | null;
        exhaustive: boolean;
        hasMore: boolean;
      };
      pageSizes.push(result.results.length);
      pageDates.push(result.results.map((row) => row.date));
      seen.push(...result.results.map((row) => Number(row.ref.split(":")[1])));
      if (!result.hasMore) {
        expect(result.exhaustive).toBe(true);
        break;
      }
      cursor = result.after ?? undefined;
    }
    expect(pageSizes).toEqual([10, 10, 5]);
    expect(new Set(seen).size).toBe(25);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index));
    expect(pageDates[0].slice(0, 5).every((date) => date === "2026-12-05")).toBe(true);
    expect(pageDates[0].slice(5).every((date) => date === "2026-12-04")).toBe(true);
    expect(pageDates[2].every((date) => date === "2026-12-01")).toBe(true);
  });
});
