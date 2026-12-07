import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  executeTool: vi.fn(),
}));

vi.mock("../ai-tools", () => ({
  executeTool: mocks.executeTool,
  collectOutcomeRefs: (outcome: { refs: unknown[] }) => outcome.refs,
  collectOutcomeSourceRefs: (outcome: { refs: { ref: string; groupId: number | null }[] }) =>
    outcome.refs.map((ref) => ({ ref: ref.ref, groupId: ref.groupId })),
  validateToolArgs: (name: string, raw: string) => {
    void name;
    return JSON.parse(raw || "{}");
  },
}));

import { MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_ROUNDS, ToolLoopError, runToolLoop } from "../ai-tool-loop";
import { RouterError, type RouterMessage, type RouterSuccess, type RouterToolCall, type RouterToolChoice, type RouterToolDefinition } from "../ai-router";
import type { ToolContext } from "../ai-tools";

const tools: RouterToolDefinition[] = [{
  type: "function",
  function: { name: "get_balances", description: "balances", parameters: { type: "object", properties: {} } },
}];

const messages: RouterMessage[] = [
  { role: "system", content: "system" },
  { role: "user", content: "whoever i owe" },
];

function context(overrides: Partial<ToolContext> = {}): ToolContext {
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
    ...overrides,
  };
}

function call(id: string, name = "get_balances", args = "{}"): RouterToolCall {
  return { id, type: "function", function: { name, arguments: args } };
}

function reply(args: Partial<RouterSuccess> & Pick<RouterSuccess, "content">): RouterSuccess {
  const toolCalls = args.toolCalls ?? [];
  return {
    content: args.content,
    toolCalls,
    finishReason: args.finishReason ?? "stop",
    meta: args.meta ?? { provider: "p", model: "m", fallback: null, status: 200 },
    message: { role: "assistant", content: args.content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
  };
}

const ref = {
  ref: "person:2",
  kind: "person" as const,
  label: "Ben",
  href: "/people/2",
  recordId: 2,
  groupId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.executeTool.mockResolvedValue({
    ok: true,
    result: { ok: true, value: 1, refs: [ref] },
    refs: [ref],
    rowCount: 1,
    error: null,
  });
});

describe("tool loop", () => {
  it("returns direct text when the model asks for no tools", async () => {
    const router = vi.fn(async (args: unknown) => {
      void args;
      return reply({ content: "You owe Ben 700 cents in Eaters." });
    });
    const result = await runToolLoop({ messages, tools, context: context(), router });
    expect(result.content).toBe("You owe Ben 700 cents in Eaters.");
    expect(result.rounds).toBe(1);
    expect(result.toolCalls).toEqual([]);
    expect(router.mock.calls[0][0]).toMatchObject({ toolChoice: "auto", parallelToolCalls: true });
  });

  it("executes tool calls, records an audit and returns the final text", async () => {
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c1")], finishReason: "tool_calls" }))
      .mockResolvedValueOnce(reply({ content: "You owe Ben 700 cents. [[person:2]]" }));
    const ctx = context();
    const result = await runToolLoop({ messages, tools, context: ctx, router });
    expect(mocks.executeTool).toHaveBeenCalledWith(ctx, "get_balances", "{}");
    expect(ctx.recheckAccess).toHaveBeenCalledTimes(1);
    expect(result.toolCalls).toEqual([
      { round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: ["person:2"], ms: expect.any(Number), error: null },
    ]);
    expect(result.refs.get("person:2")).toEqual(ref);
    expect(result.content).toContain("[[person:2]]");
    const secondMessages = (router.mock.calls[1][0] as { messages: RouterMessage[] }).messages;
    expect(secondMessages.some((message) => message.role === "tool" && message.tool_call_id === "c1")).toBe(true);
    expect(secondMessages.some((message) => message.role === "assistant" && message.tool_calls)).toBe(true);
  });

  it("forces the first round to the named tool and returns to automatic choice after it", async () => {
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c1")], finishReason: "tool_calls" }))
      .mockResolvedValueOnce(reply({ content: "You owe Ben 700 cents." }));
    const result = await runToolLoop({
      messages,
      tools,
      context: context(),
      router,
      toolChoice: { type: "function", function: { name: "get_balances" } },
    });
    expect(router.mock.calls[0][0]).toMatchObject({
      toolChoice: { type: "function", function: { name: "get_balances" } },
    });
    expect(router.mock.calls[1][0]).toMatchObject({ toolChoice: "auto" });
    expect(result.content).toBe("You owe Ben 700 cents.");
  });

  it("bounds the rounds and forces a final text-only round", async () => {
    const router = vi.fn(async (args: { toolChoice?: RouterToolChoice }) => {
      if (args.toolChoice === "none") return reply({ content: "Final answer." });
      return reply({ content: "", toolCalls: [call(`c${Math.random()}`)], finishReason: "tool_calls" });
    });
    const result = await runToolLoop({ messages, tools, context: context(), router });
    expect(router).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(router.mock.calls.at(-1)![0]).toMatchObject({ toolChoice: "none" });
    expect(result.content).toBe("Final answer.");
    expect(result.rounds).toBe(MAX_TOOL_ROUNDS);
  });

  it("executes at most the bounded number of calls per round and reports the rest", async () => {
    const many = Array.from({ length: MAX_TOOL_CALLS_PER_ROUND + 2 }, (_, index) => call(`c${index}`));
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: many, finishReason: "tool_calls" }))
      .mockResolvedValueOnce(reply({ content: "Done." }));
    const result = await runToolLoop({ messages, tools, context: context(), router });
    expect(mocks.executeTool).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_ROUND);
    expect(result.toolCalls.filter((audit) => audit.ok)).toHaveLength(MAX_TOOL_CALLS_PER_ROUND);
    expect(result.toolCalls.filter((audit) => !audit.ok)).toHaveLength(2);
    expect(result.toolCalls.at(-1)!.error).toContain("Too many tool calls");
  });

  it("re-checks access before every invocation and stops when access is lost", async () => {
    const lost = vi.fn(async () => {
      throw Object.assign(new Error("You are not a member of this group"), { status: 403 });
    });
    const router = vi.fn().mockResolvedValueOnce(reply({
      content: "",
      toolCalls: [call("c1"), call("c2")],
      finishReason: "tool_calls",
    }));
    await expect(runToolLoop({ messages, tools, context: context({ recheckAccess: lost }), router }))
      .rejects.toMatchObject({ status: 403 });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(mocks.executeTool).not.toHaveBeenCalled();
  });

  it("returns tool validation failures to the model instead of crashing", async () => {
    mocks.executeTool.mockResolvedValueOnce({
      ok: false,
      result: { ok: false, error: "Unknown tool: nope" },
      refs: [],
      rowCount: 0,
      error: "Unknown tool: nope",
    });
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c1", "nope")], finishReason: "tool_calls" }))
      .mockResolvedValueOnce(reply({ content: "I could not check that." }));
    const result = await runToolLoop({ messages, tools, context: context(), router });
    expect(result.content).toBe("I could not check that.");
    expect(result.toolCalls[0]).toMatchObject({ ok: false, error: "Unknown tool: nope" });
    const toolMessage = (router.mock.calls[1][0] as { messages: RouterMessage[] }).messages
      .find((message) => message.role === "tool");
    expect(toolMessage?.content).toContain("Unknown tool: nope");
  });

  it("stops at the overall deadline", async () => {
    let now = 0;
    const router = vi.fn(async () => {
      now += 30;
      return reply({ content: "", toolCalls: [call("c1")], finishReason: "tool_calls" });
    });
    await expect(runToolLoop({
      messages,
      tools,
      context: context(),
      router,
      deadlineMs: 25,
      now: () => now,
    })).rejects.toMatchObject({ status: 503 });
  });

  it("bounds a slow tool call by the remaining turn deadline", async () => {
    mocks.executeTool.mockImplementationOnce(() => new Promise(() => {}));
    const router = vi.fn().mockResolvedValueOnce(reply({
      content: "",
      toolCalls: [call("c1")],
      finishReason: "tool_calls",
    }));
    await expect(runToolLoop({
      messages,
      tools,
      context: context(),
      router,
      deadlineMs: 20,
      now: () => 0,
    })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("took too long"),
    });
  });

  it("bounds a slow router attempt by the remaining turn deadline", async () => {
    const router = vi.fn(() => new Promise<RouterSuccess>(() => {}));
    await expect(runToolLoop({
      messages,
      tools,
      context: context(),
      router,
      deadlineMs: 20,
      now: () => 0,
    })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("took too long"),
    });
    expect(router).toHaveBeenCalledTimes(1);
  });

  it("bounds an empty-reply retry by the same remaining turn deadline", async () => {
    const router = vi.fn()
      .mockRejectedValueOnce(new RouterError("The AI service returned an empty reply, so nothing was recorded. Please try again.", 502))
      .mockImplementationOnce(() => new Promise<RouterSuccess>(() => {}));
    await expect(runToolLoop({
      messages,
      tools,
      context: context(),
      router,
      deadlineMs: 20,
      now: () => 0,
    })).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining("took too long"),
    });
    expect(router).toHaveBeenCalledTimes(2);
  });
});

describe("turn abort signal", () => {
  it("aborts the context signal when the tool deadline expires", async () => {
    mocks.executeTool.mockImplementationOnce(() => new Promise(() => {}));
    const ctx = context();
    const router = vi.fn().mockResolvedValueOnce(reply({
      content: "",
      toolCalls: [call("c1", "propose_expense_draft")],
      finishReason: "tool_calls",
    }));
    await expect(runToolLoop({
      messages,
      tools,
      context: ctx,
      router,
      deadlineMs: 20,
      now: () => 0,
    })).rejects.toMatchObject({ status: 503 });
    expect(ctx.signal?.aborted).toBe(true);
  });
});

describe("empty router reply retry", () => {
  it("retries the same round once when the router throws an empty-reply error", async () => {
    const router = vi.fn()
      .mockRejectedValueOnce(new RouterError("The AI service returned an empty reply, so nothing was recorded. Please try again.", 502))
      .mockResolvedValueOnce(reply({ content: "All 25 coffee runs.", toolCalls: [], finishReason: "stop" }));
    const result = await runToolLoop({ messages, tools, context: context(), router, deadlineMs: 10_000 });
    expect(router).toHaveBeenCalledTimes(2);
    expect(result.content).toBe("All 25 coffee runs.");
    expect(result.rounds).toBe(1);
  });

  it("retries once when the router returns neither content nor tool calls", async () => {
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [], finishReason: "stop" }))
      .mockResolvedValueOnce(reply({ content: "Recovered.", toolCalls: [], finishReason: "stop" }));
    const result = await runToolLoop({ messages, tools, context: context(), router, deadlineMs: 10_000 });
    expect(router).toHaveBeenCalledTimes(2);
    expect(result.content).toBe("Recovered.");
  });
});

describe("empty final round and partial audits", () => {
  const toolOutcome = {
    ok: true,
    result: { ok: true, results: [] },
    refs: [],
    rowCount: 1,
    error: null,
    facts: [],
  };

  it("carries audits and last finish reason when the router fails after tools ran", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.executeTool.mockResolvedValue(toolOutcome);
    const router = vi.fn()
      .mockResolvedValueOnce(reply({
        content: "",
        toolCalls: [call("c1", "search_records")],
        finishReason: "tool_calls",
      }))
      .mockRejectedValueOnce(new RouterError("The AI service could not be reached.", 503));
    const result = await runToolLoop({ messages, tools, context: context(), router, deadlineMs: 10_000 }).catch((error) => error);
    expect(result).toBeInstanceOf(RouterError);
    expect(result.message).toBe("The AI service could not be reached.");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.rounds).toBe(2);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("re-asks the final empty round with the answer-now note and returns the final answer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.executeTool.mockResolvedValue(toolOutcome);
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c1", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c2", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c3", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c4", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c5", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [], finishReason: "length" }))
      .mockResolvedValueOnce(reply({ content: "I found 25 coffee runs; more exist.", toolCalls: [], finishReason: "stop" }));
    const result = await runToolLoop({ messages, tools, context: context(), router, deadlineMs: 10_000 });
    expect(result.content).toBe("I found 25 coffee runs; more exist.");
    expect(result.toolCalls).toHaveLength(5);
    expect(result.rounds).toBe(6);
    expect(router).toHaveBeenCalledTimes(7);
    const retryMessages = router.mock.calls[6][0].messages as { role: string; content: string }[];
    expect(retryMessages.at(-1)).toEqual({
      role: "user",
      content: "Answer now from the results you have already. If a search said exhaustive is false, say how many you have seen and that more exist; do not call tools.",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("round=6"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("finish_reason=length"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("tools=5"));
  });

  it("raises a retryable error when the final round returns tool calls and no text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.executeTool.mockResolvedValue(toolOutcome);
    const router = vi.fn()
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c1", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c2", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c3", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c4", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c5", "search_records")] }))
      .mockResolvedValueOnce(reply({ content: "", toolCalls: [call("c6", "search_records")], finishReason: "tool_calls" }));
    const error = await runToolLoop({ messages, tools, context: context(), router, deadlineMs: 10_000 })
      .catch((caught) => caught);
    expect(error).toBeInstanceOf(ToolLoopError);
    expect(error).toMatchObject({ status: 502, rounds: MAX_TOOL_ROUNDS });
    expect(error.message).toContain("could not finish checking your records");
    expect(error.message).toContain("Please try again");
    expect(error.toolCalls.filter((audit: { ok: boolean }) => audit.ok)).toHaveLength(5);
    expect(error.toolCalls.at(-1)).toMatchObject({ ok: false, error: expect.stringContaining("final text round") });
    expect(router).toHaveBeenCalledTimes(6);
  });
});
