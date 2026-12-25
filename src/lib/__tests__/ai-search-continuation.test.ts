import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  Object.assign(sql, { transaction });
  return { sql, transaction };
});

vi.mock("../db", () => ({ sql: mocks.sql }));

import { runToolLoop } from "../ai-tool-loop";
import { executeTool, TOOL_DEFINITIONS, type ToolContext } from "../ai-tools";
import type { RouterMessage, RouterSuccess, RouterToolCall } from "../ai-router";

function row(id: number, totalCount = 55) {
  return {
    id,
    group_id: 7,
    group_name: "Eaters",
    title: `E${id}`,
    amount_cents: 1000 + id,
    currency: "USD",
    converted_cents: 1000 + id,
    date: "2026-12-01",
    payer_id: 1,
    payer_name: "Mia",
    split_method: "equal",
    notes: "",
    matched: [],
    total_count: totalCount,
  };
}

function context(): ToolContext {
  return {
    viewerId: 1,
    groupId: 7,
    groupName: "Eaters",
    groupCurrency: "USD",
    conversationId: 4,
    memberIds: new Set([1, 2]),
    memberNames: new Map([[1, "Mia"], [2, "Ben"]]),
    categoryIds: new Set(),
    timeZone: "UTC",
    recheckAccess: vi.fn(async () => {}),
    getTurnSourceRefs: () => [],
  };
}

function reply(content: string, toolCalls: RouterToolCall[] = []): RouterSuccess {
  return {
    content,
    toolCalls,
    finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
    meta: { provider: "p", model: "m", fallback: null, status: 200 },
    message: { role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
  };
}

function call(id: string, args: Record<string, unknown>): RouterToolCall {
  return { id, type: "function", function: { name: "search_records", arguments: JSON.stringify(args) } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(mocks.sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
});

describe("search continuation through the tool loop", () => {
  it("pages 55 rows with only the short after token and keeps the exact ordered set", async () => {
    let page = 0;
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        page++;
        if (page === 1) return Promise.resolve(Array.from({ length: 50 }, (_, index) => row(55 - index)));
        if (page === 2) return Promise.resolve(Array.from({ length: 5 }, (_, index) => row(5 - index, 55)));
      }
      return Promise.resolve([]);
    });
    const seen: string[] = [];
    const router = vi.fn(async (request: { messages: RouterMessage[] }) => {
      const toolMessages = request.messages.filter((message) => message.role === "tool");
      if (toolMessages.length === 0) {
        return reply("", [call("c1", { kind: "expense", limit: 50 })]);
      }
      if (toolMessages.length === 1) {
        const result = JSON.parse(String(toolMessages[0].content)) as { after: string | null };
        if (!result.after) throw new Error("first page should carry a continuation token");
        return reply("", [call("c2", { kind: "expense", limit: 50, after: result.after })]);
      }
      for (const message of toolMessages) {
        const result = JSON.parse(String(message.content)) as { results: { ref: string }[] };
        seen.push(...result.results.map((entry) => entry.ref));
      }
      return reply("You have 55 matching expenses.");
    });
    const result = await runToolLoop({
      messages: [{ role: "system", content: "system" }, { role: "user", content: "all coffee" }],
      tools: TOOL_DEFINITIONS,
      context: context(),
      router,
    });
    expect(result.content).toBe("You have 55 matching expenses.");
    expect(result.toolCalls.map((entry) => entry.rowCount)).toEqual([50, 5]);
    expect(seen).toEqual(Array.from({ length: 55 }, (_, index) => `expense:${55 - index}`));
    expect(new Set(seen).size).toBe(55);
    expect(result.searchCoverage).toEqual([
      expect.objectContaining({ total: 55, covered: 55, exhaustive: true }),
    ]);
  });

  it("keeps the exact ordered mixed-kind set across a null-date page boundary", async () => {
    const expenseRows = [
      { ...row(10), date: "2026-12-06", total_count: 2 },
      { ...row(9), date: "2026-12-06", total_count: 2 },
    ];
    const paymentRow = {
      id: 8, group_id: 7, group_name: "Eaters", payer_id: 1, payer_name: "Mia",
      recipient_id: 2, recipient_name: "Ben", amount_cents: 800, currency: "USD",
      converted_cents: 800, date: "2026-12-05", note: "", total_count: 1,
    };
    const adjustmentRow = {
      id: 7, group_id: 7, group_name: "Eaters", title: "Adjustment", amount_cents: 700,
      currency: "USD", date: "2026-12-04", allocations: [], total_count: 1,
    };
    const groupRows = [
      { id: 5, name: "Home", currency: "USD", total_count: 2 },
      { id: 4, name: "Work", currency: "USD", total_count: 2 },
    ];
    const peopleRows = [
      { id: 3, display_name: "Cat", username: "cat", total_count: 2 },
      { id: 2, display_name: "Ben", username: "ben", total_count: 2 },
    ];
    let adjustmentCalls = 0;
    let expenseCalls = 0;
    let paymentCalls = 0;
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("FROM expenses e")) {
        expenseCalls++;
        return Promise.resolve(expenseCalls === 1 ? expenseRows : []);
      }
      if (text.includes("FROM settlements s")) {
        paymentCalls++;
        return Promise.resolve(paymentCalls === 1 ? [paymentRow] : []);
      }
      if (text.includes("FROM group_obligations go")) {
        adjustmentCalls++;
        return Promise.resolve(adjustmentCalls === 1 ? [adjustmentRow] : []);
      }
      if (text.includes("FROM groups g")) return Promise.resolve(groupRows);
      if (text.includes("FROM users u")) return Promise.resolve(peopleRows);
      return Promise.resolve([]);
    });
    const pages: string[][] = [];
    const router = vi.fn(async (request: { messages: RouterMessage[] }) => {
      const toolMessages = request.messages.filter((message) => message.role === "tool");
      if (toolMessages.length === 0) return reply("", [call("c1", { kind: "all", limit: 4 })]);
      const result = JSON.parse(String(toolMessages.at(-1)!.content)) as {
        results: { ref: string }[];
        after: string | null;
      };
      if (!Array.isArray(result.results)) {
        pages.push([`ERROR:${JSON.stringify(result)}`]);
        return reply("Eight records.");
      }
      pages.push(result.results.map((entry) => entry.ref));
      if (result.after) return reply("", [call("c2", { kind: "all", limit: 4, after: result.after })]);
      return reply("Eight records.");
    });
    const result = await runToolLoop({
      messages: [{ role: "system", content: "system" }, { role: "user", content: "everything" }],
      tools: TOOL_DEFINITIONS,
      context: context(),
      router,
    });
    expect(result.content).toBe("Eight records.");
    expect(pages.flat()).toEqual([
      "expense:10", "expense:9", "payment:8", "adjustment:7",
      "group:5", "group:4", "person:3", "person:2",
    ]);
    expect(new Set(pages.flat()).size).toBe(8);
  });

  it("rejects a null date on a dated continuation token", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        return Promise.resolve([{ ...row(10), total_count: 2 }, { ...row(9), total_count: 2 }]);
      }
      return Promise.resolve([]);
    });
    const first = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 1 }));
    const result = first.result as { after: string | null };
    expect(result.after).toBeTruthy();
    const corrupted = result.after!.replace(/@\d{4}-\d{2}-\d{2}~/, "@-~");
    const rejected = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 1, after: corrupted }));
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("continuation");
  });

  it("rejects a continuation whose covered and total counts were rewritten", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        return Promise.resolve(Array.from({ length: 11 }, (_, index) => row(25 - index, 25)));
      }
      return Promise.resolve([]);
    });
    const first = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10 }));
    const after = (first.result as { after: string | null }).after;
    expect(after).toBeTruthy();
    const counts = /\+(\d+):(\d+)~[0-9a-f]{16}$/.exec(after!);
    expect(counts).toBeTruthy();
    const tampered = after!.replace(/\+(\d+):(\d+)~/, `+${Number(counts![1]) + 1}:${Number(counts![2]) + 99}~`);
    const rejected = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10, after: tampered }));
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("continuation");
  });

  it("rejects a continuation whose cursor was moved", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        return Promise.resolve(Array.from({ length: 11 }, (_, index) => row(25 - index, 25)));
      }
      return Promise.resolve([]);
    });
    const first = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10 }));
    const after = (first.result as { after: string | null }).after;
    expect(after).toBeTruthy();
    const id = /^expense:(\d+)@/.exec(after!);
    expect(id).toBeTruthy();
    const tampered = after!.replace(/^expense:\d+@/, `expense:${Number(id![1]) - 1}@`);
    const rejected = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10, after: tampered }));
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("continuation");
  });

  it("rejects a continuation signed with a different process key", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        return Promise.resolve(Array.from({ length: 11 }, (_, index) => row(25 - index, 25)));
      }
      return Promise.resolve([]);
    });
    const first = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10 }));
    const after = (first.result as { after: string | null }).after;
    expect(after).toBeTruthy();
    vi.resetModules();
    const fresh = await import("../ai-tools");
    const rejected = await fresh.executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10, after }));
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("Start a new search");
  });
});

describe("mixed-kind pagination coverage", () => {
  const expenseRows = [
    { ...row(10), date: "2026-12-06" },
    { ...row(9), date: "2026-12-04" },
  ].map((entry) => ({ ...entry, total_count: 2 }));
  const paymentRows = [
    {
      id: 8, group_id: 7, group_name: "Eaters", payer_id: 1, payer_name: "Mia",
      recipient_id: 2, recipient_name: "Ben", amount_cents: 800, currency: "USD",
      converted_cents: 800, date: "2026-12-05", note: "", total_count: 2,
    },
    {
      id: 2, group_id: 7, group_name: "Eaters", payer_id: 1, payer_name: "Mia",
      recipient_id: 2, recipient_name: "Ben", amount_cents: 200, currency: "USD",
      converted_cents: 200, date: "2026-12-01", note: "", total_count: 2,
    },
  ];
  const adjustmentRows = [
    {
      id: 7, group_id: 7, group_name: "Eaters", title: "Adjustment seven", amount_cents: 700,
      currency: "USD", date: "2026-12-04", allocations: [], total_count: 2,
    },
    {
      id: 1, group_id: 7, group_name: "Eaters", title: "Adjustment one", amount_cents: 100,
      currency: "USD", date: "2026-11-30", allocations: [], total_count: 2,
    },
  ];
  const groupRows = [
    { id: 5, name: "Home", currency: "USD", total_count: 2 },
    { id: 4, name: "Work", currency: "USD", total_count: 2 },
  ];
  const peopleRows = [
    { id: 3, display_name: "Cat", username: "cat", total_count: 2 },
    { id: 2, display_name: "Ben", username: "ben", total_count: 2 },
  ];

  function afterCursor(rows: { date?: string | null; id: number }[], date: unknown, id: unknown) {
    if (typeof date !== "string" || typeof id !== "number") return rows;
    return rows.filter((entry) => {
      const rowDate = entry.date ?? null;
      if (rowDate === null) return false;
      return rowDate < date || (rowDate === date && entry.id < id);
    });
  }

  function installMixedPages() {
    mocks.sql.mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      if (text.includes("FROM expenses e")) {
        const dated = text.includes("e.expense_date <");
        const date = dated ? values[values.length - 4] : undefined;
        const id = dated ? values[values.length - 3] : undefined;
        return Promise.resolve([...afterCursor(expenseRows, date, id)]);
      }
      if (text.includes("FROM settlements s")) {
        const date = text.includes("s.settled_date <") ? values[values.length - 3] : undefined;
        const id = text.includes("s.settled_date <") ? values[values.length - 2] : undefined;
        return Promise.resolve([...afterCursor(paymentRows, date, id)]);
      }
      if (text.includes("FROM group_obligations go")) {
        const numeric = values.filter((value): value is number => typeof value === "number");
        const dates = values.filter((value): value is string =>
          typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
        );
        const date = dates.length > 0 ? dates[dates.length - 1] : undefined;
        const id = numeric.length > 1 ? numeric[numeric.length - 2] : undefined;
        return Promise.resolve([...afterCursor(adjustmentRows, date, id)]);
      }
      if (text.includes("FROM groups g")) {
        const id = Number(values[values.length - 2] ?? 0);
        return Promise.resolve(groupRows.filter((entry) => entry.id < id || id === 0));
      }
      if (text.includes("FROM users u")) {
        const id = Number(values[values.length - 2] ?? 0);
        return Promise.resolve(peopleRows.filter((entry) => entry.id < id || id === 0));
      }
      return Promise.resolve([]);
    });
  }

  const expected = [
    "expense:10", "payment:8", "expense:9", "adjustment:7", "payment:2", "adjustment:1",
    "group:5", "group:4", "person:3", "person:2",
  ];

  for (const limit of [1, 2]) {
    it(`returns every mixed-kind record once at limit ${limit} and only claims exhaustive at the end`, async () => {
      installMixedPages();
      const pages: string[][] = [];
      const checks: { covered: number; totalMatches: number; exhaustive: boolean; hasMore: boolean; truncated: boolean }[] = [];
      let after: string | undefined;
      for (let index = 0; index < 20; index++) {
        const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "all", limit, after }));
        expect(outcome.ok).toBe(true);
        const result = outcome.result as {
          results: { ref: string }[];
          after: string | null;
          covered: number;
          totalMatches: number;
          exhaustive: boolean;
          hasMore: boolean;
          truncated: boolean;
        };
        pages.push(result.results.map((entry) => entry.ref));
        checks.push(result);
        if (!result.hasMore) break;
        expect(result.exhaustive).toBe(false);
        expect(result.truncated).toBe(true);
        expect(result.after).toEqual(expect.any(String));
        after = result.after ?? undefined;
      }
      expect(pages.flat()).toEqual(expected);
      expect(new Set(pages.flat()).size).toBe(expected.length);
      const last = checks[checks.length - 1];
      expect(last.exhaustive).toBe(true);
      expect(last.truncated).toBe(false);
      expect(last.covered).toBe(last.totalMatches);
      expect(last.totalMatches).toBe(expected.length);
      expect(checks.slice(0, -1).every((entry) => entry.exhaustive === false && entry.truncated === true && entry.covered < entry.totalMatches)).toBe(true);
    });
  }
});
