import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  Object.assign(sql, { transaction });
  return {
    sql,
    transaction,
    requireSessionToken: vi.fn(),
    requireUser: vi.fn(),
    requireAiChatGroup: vi.fn(),
    ensureConversation: vi.fn(),
    appendMessage: vi.fn(),
    insertChatAttachment: vi.fn(),
    insertChatAttachments: vi.fn(),
    loadActiveDraft: vi.fn(),
    loadAiChatContext: vi.fn(),
    loadAiChatTurnEntryForToken: vi.fn(),
    loadConversationMessages: vi.fn(),
    loadPreRouterState: vi.fn(),
    loadRouterWindow: vi.fn(),
    loadTurnResponse: vi.fn(),
    startAiChatUserTurn: vi.fn(),
    claimUserMessage: vi.fn(),
    findClientRequestReply: vi.fn(),
    loadStoredRequest: vi.fn(),
    storedRequestMatches: vi.fn(),
    finalizeAssistantReply: vi.fn(),
    cancelDraftById: vi.fn(),
    callRouter: vi.fn(),
    runToolLoop: vi.fn(),
    executeTool: vi.fn(),
    accessibleRefs: vi.fn(),
    sourceRefsAccessible: vi.fn(),
    compactionConfig: vi.fn(),
    maybeCompactConversation: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ sql: mocks.sql }));
vi.mock("@/lib/auth", async (original) => {
  const real = await original<typeof import("@/lib/auth")>();
  return { ...real, requireSessionToken: mocks.requireSessionToken, requireUser: mocks.requireUser };
});
vi.mock("@/lib/ai-router", () => ({
  callRouter: mocks.callRouter,
  RouterError: class RouterError extends Error {
    status = 503;
  },
}));
vi.mock("@/lib/ai-expense-chat", () => ({
  appendMessage: mocks.appendMessage,
  ensureConversation: mocks.ensureConversation,
  insertChatAttachment: mocks.insertChatAttachment,
  insertChatAttachments: mocks.insertChatAttachments,
  loadActiveDraft: mocks.loadActiveDraft,
  loadAiChatContext: mocks.loadAiChatContext,
  loadAiChatTurnEntryForToken: mocks.loadAiChatTurnEntryForToken,
  loadConversationMessages: mocks.loadConversationMessages,
  loadPreRouterState: mocks.loadPreRouterState,
  loadRouterWindow: mocks.loadRouterWindow,
  loadTurnResponse: mocks.loadTurnResponse,
  startAiChatUserTurn: mocks.startAiChatUserTurn,
  claimUserMessage: mocks.claimUserMessage,
  findClientRequestReply: mocks.findClientRequestReply,
  loadStoredRequest: mocks.loadStoredRequest,
  storedRequestMatches: mocks.storedRequestMatches,
  finalizeAssistantReply: mocks.finalizeAssistantReply,
  cancelDraftById: mocks.cancelDraftById,
  requireAiChatGroup: mocks.requireAiChatGroup,
  AI_CHAT_CLAIM_TTL_MS: 120_000,
}));
vi.mock("@/lib/ai-chat-compaction", () => ({
  compactionConfig: mocks.compactionConfig,
  maybeCompactConversation: mocks.maybeCompactConversation,
}));
vi.mock("@/lib/ai-tool-loop", () => ({
  runToolLoop: mocks.runToolLoop,
  mergeSearchCoverage: (...lists: unknown[][]) => lists.flat(),
  TOOL_LOOP_DEADLINE_MS: 50_000,
}));
vi.mock("@/lib/ai-tools", async (original) => {
  const real = await original<typeof import("@/lib/ai-tools")>();
  return { ...real, executeTool: mocks.executeTool };
});
vi.mock("@/lib/ai-answer-links", async (original) => {
  const real = await original<typeof import("@/lib/ai-answer-links")>();
  return { ...real, accessibleRefs: mocks.accessibleRefs, sourceRefsAccessible: mocks.sourceRefsAccessible };
});

const { POST } = await import("@/app/api/groups/[id]/ai-chat/messages/route");

const group = { id: 7, name: "Eaters", currency: "USD" };
const members = [
  { id: 1, displayName: "Mia", username: "mia" },
  { id: 2, displayName: "Ben", username: "ben" },
  { id: 3, displayName: "Cat", username: "cat" },
];
const meta = { provider: "anthropic", model: "claude", fallback: null, status: 200 };
const personRef = { ref: "person:2", kind: "person" as const, label: "Ben", href: "/people/2", recordId: 2, groupId: null };

function request(body: string) {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages", {
    method: "POST",
    body: JSON.stringify({ body }),
    headers: { "content-type": "application/json" },
  });
}

function requestWith(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

function requestWithFiles(
  files: { name: string; type: string; bytes: Buffer }[],
  body: string,
  clientRequestId: string
) {
  const form = new FormData();
  form.set("body", body);
  form.set("clientRequestId", clientRequestId);
  for (const file of files) {
    form.append("files", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
  }
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages", {
    method: "POST",
    body: form,
  });
}

const context = { params: Promise.resolve({ id: "7" }) };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sql.mockReset();
  mocks.sql.mockResolvedValue([]);
  mocks.transaction.mockReset();
  mocks.transaction.mockImplementation(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(mocks.sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  vi.stubEnv("MROUTER_PASSWORD", "test-password");
  mocks.requireSessionToken.mockResolvedValue("a".repeat(64));
  mocks.requireUser.mockResolvedValue({ id: 1, displayName: "Mia" });
  mocks.requireAiChatGroup.mockResolvedValue(group);
  mocks.ensureConversation.mockResolvedValue(4);
  mocks.appendMessage.mockResolvedValue(10);
  mocks.claimUserMessage.mockResolvedValue({ id: 10, claimed: true, requestState: "running", retryAfterMs: 120_000, attemptToken: "attempt", claimExpiresAt: null, body: "coffee" });
  mocks.findClientRequestReply.mockResolvedValue(null);
  mocks.loadStoredRequest.mockResolvedValue(null);
  mocks.storedRequestMatches.mockReturnValue(true);
  mocks.finalizeAssistantReply.mockResolvedValue({ won: true, messageId: 22, replyId: 22 });
  mocks.loadAiChatContext.mockResolvedValue({
    groupId: 7, groupName: "Eaters", currency: "USD", members, categories: [],
  });
  mocks.loadAiChatTurnEntryForToken.mockImplementation(async (_token: string, groupId: number) => {
    const user = await mocks.requireUser();
    const resolvedGroup = await mocks.requireAiChatGroup(groupId, user.id);
    const loadedContext = await mocks.loadAiChatContext(groupId, user.id, resolvedGroup.name, resolvedGroup.currency);
    return { user, group: resolvedGroup, context: loadedContext };
  });
  mocks.startAiChatUserTurn.mockImplementation(async (args: {
    groupId: number;
    userId: number;
    body: string;
    clientRequestId: string | null;
    attemptToken: string | null;
    receipts: { filename: string; mime: string; data: Buffer }[];
    claimTtlMs?: number;
  }) => {
    const conversationId = await mocks.ensureConversation(args.groupId, args.userId);
    if (args.clientRequestId) {
      const storedRequest = await mocks.loadStoredRequest(conversationId, args.clientRequestId);
      if (storedRequest && !mocks.storedRequestMatches(storedRequest, args.body, args.receipts)) {
        const { DomainError } = await import("@/lib/errors");
        throw new DomainError("This request was already sent with different content.", 409);
      }
      const claim = await mocks.claimUserMessage({
        conversationId,
        body: args.body,
        clientRequestId: args.clientRequestId,
        attemptToken: args.attemptToken,
        claimTtlMs: args.claimTtlMs,
      });
      return {
        conversationId,
        userMessageId: claim.id,
        claimed: claim.claimed,
        retryAfterMs: claim.retryAfterMs,
        storedRequest,
      };
    }
    const userMessageId = await mocks.appendMessage({ conversationId, role: "user", body: args.body });
    return { conversationId, userMessageId, claimed: true, retryAfterMs: 120_000, storedRequest: null };
  });
  mocks.insertChatAttachments.mockImplementation(async (entries: unknown[]) => {
    const ids: number[] = [];
    for (const entry of entries) ids.push(await mocks.insertChatAttachment(entry));
    return ids;
  });
  mocks.loadRouterWindow.mockResolvedValue([]);
  mocks.compactionConfig.mockReturnValue({ triggerChars: 4000, minMessages: 8, recentWindow: 4 });
  mocks.maybeCompactConversation.mockResolvedValue({ latest: null, compactedThisTurn: false, overheadMs: 0 });
  mocks.loadActiveDraft.mockResolvedValue(null);
  mocks.loadPreRouterState.mockImplementation(async (args: {
    conversationId: number;
    currentUserMessageId: number;
    viewerId: number;
    groupId: number;
    groupName: string;
    members: typeof members;
  }) => {
    const config = mocks.compactionConfig();
    const compaction = await mocks.maybeCompactConversation(args);
    const throughMessageId = compaction.latest?.throughMessageId ?? null;
    const history = await mocks.loadRouterWindow(
      args.conversationId,
      throughMessageId,
      args.currentUserMessageId,
      compaction.latest ? config.recentWindow : 20,
      args.viewerId,
      args.groupId,
    );
    const activeDraft = await mocks.loadActiveDraft(args.conversationId, args.viewerId, args.groupId);
    return { compaction, history, activeDraft };
  });
  mocks.loadConversationMessages.mockResolvedValue({ messages: [], hasMore: false });
  mocks.loadTurnResponse.mockImplementation(async (conversationId: number, groupId: number, userId: number, limit: number) => {
    const page = await mocks.loadConversationMessages(conversationId, groupId, userId, limit);
    const activeDraft = await mocks.loadActiveDraft(conversationId, userId, groupId);
    return { messages: page.messages, hasMore: page.hasMore, activeDraft };
  });
  mocks.executeTool.mockResolvedValue({ ok: true, result: {}, refs: [], rowCount: 0, error: null, facts: [] });
  mocks.runToolLoop.mockResolvedValue({
    content: "You owe Ben 700 cents in Eaters. [[person:2]]",
    meta,
    toolCalls: [
      { round: 1, name: "get_balances", args: {}, ok: true, rowCount: 2, refs: ["person:2"], ms: 4, error: null },
    ],
    refs: new Map([["person:2", personRef]]),
    rounds: 2,
    durationMs: 9,
  });
  mocks.accessibleRefs.mockResolvedValue(new Set(["person:2"]));
  mocks.sourceRefsAccessible.mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AI chat message turn", () => {
  it("sends an open-ended balance question through native tool calling", async () => {
    const response = await POST(request("whoever i owe"), context);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as { tools: { function: { name: string } }[]; context: { viewerId: number; groupId: number } };
    expect(loopArgs.context).toMatchObject({ viewerId: 1, groupId: 7 });
    expect(loopArgs.tools.map((tool) => tool.function.name)).toEqual([
      "search_records", "summarize_records", "get_record", "get_balances", "explain_ledger", "what_if", "propose_expense_draft", "compose_answer",
    ]);
    expect(json.route).toEqual(meta);
    expect(json.tools).toEqual([
      { round: 1, name: "get_balances", args: {}, ok: true, rowCount: 2, refs: ["person:2"], ms: 4, error: null },
    ]);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({
      body: "You owe Ben 700 cents in Eaters.",
      evidenceLinks: [{ kind: "person", label: "Ben", href: "/people/2", recordId: 2 }],
      evidenceRefs: [{ ref: "person:2", groupId: null }],
    });
  });

  it("stores no evidence refs for a reply that made no tool calls after a large history", async () => {
    mocks.loadRouterWindow.mockResolvedValue(Array.from({ length: 96 }, (_, index) => ({
      role: "assistant",
      body: `history ${index + 1}`,
      sourceRefs: [{ ref: `expense:${index + 1}`, groupId: 7 }],
    })));
    mocks.runToolLoop.mockResolvedValue({
      content: "blueberry",
      meta,
      toolCalls: [],
      refs: new Map(),
      facts: [],
      searchCoverage: [],
      proposedDraftId: null,
      rounds: 1,
      durationMs: 3,
    });
    const response = await POST(request("reply with just the word blueberry"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.evidenceRefs).toEqual([]);
    expect(assistant.sourceRefs).toHaveLength(97);
  });

  it("stores exactly the refs a summarize_records turn returned as evidence", async () => {
    const orbitRefs = Array.from({ length: 55 }, (_, index) => ({ ref: `expense:${index + 1}`, groupId: 7 }));
    mocks.runToolLoop.mockResolvedValue({
      content: "The Orbit notes add up to $70.40 USD across 55 records.",
      meta,
      toolCalls: [{ round: 1, name: "summarize_records", args: {}, ok: true, rowCount: 55, refs: orbitRefs.map((ref) => ref.ref), ms: 4, error: null }],
      refs: new Map(orbitRefs.map((ref) => [ref.ref, { ...ref, kind: "expense", label: ref.ref, href: "/groups/7", recordId: Number(ref.ref.split(":")[1]) }])),
      facts: [],
      searchCoverage: [],
      proposedDraftId: null,
      rounds: 2,
      durationMs: 9,
    });
    const response = await POST(request("how much do all the orbit notes add up to?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.evidenceRefs).toEqual(orbitRefs);
  });

  it("passes the client's IANA time zone to the prompt and the tools", async () => {
    const response = await POST(requestWith({ body: "whoever i owe", today: "2026-12-05", timeZone: "America/Los_Angeles" }), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as {
      context: { timeZone: string };
      messages: { role: string; content: unknown }[];
    };
    expect(loopArgs.context.timeZone).toBe("America/Los_Angeles");
    const content = loopArgs.messages.at(-1)!.content as { text: string }[];
    expect(content[0].text).toContain('timezone="America/Los_Angeles"');
  });

  it("falls back to UTC when the client time zone is invalid", async () => {
    const response = await POST(requestWith({ body: "whoever i owe", timeZone: "Not/AZone" }), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as {
      context: { timeZone: string };
      messages: { role: string; content: unknown }[];
    };
    expect(loopArgs.context.timeZone).toBe("UTC");
    const content = loopArgs.messages.at(-1)!.content as { text: string }[];
    expect(content[0].text).toContain('timezone="UTC"');
  });

  it("resolves a null-group expense ref before storing a search-only answer", async () => {
    const expenseRef = {
      ref: "expense:144", kind: "expense" as const, label: "Coffee (2026-12-05)",
      href: "/groups/7?expense=144", recordId: 144, groupId: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "You have 25 coffee runs.",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 25, refs: ["expense:144"], ms: 4, error: null }],
      refs: new Map([["expense:144", expenseRef]]),
      rounds: 2,
      durationMs: 9,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:144"]));
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockResolvedValueOnce([{ id: 144, group_id: "7", group_name: "Eaters" }]);
    const response = await POST(request("list every coffee run i've logged"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.sourceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "expense:144", groupId: 7, groupName: "Eaters" }),
    ]));
    expect(assistant.sourceRefs.every((ref: { ref: string; groupId: number | null }) =>
      !/^(expense|adjustment):/.test(ref.ref) || typeof ref.groupId === "number"
    )).toBe(true);
  });

  it("withholds an answer when a record read this turn cannot be resolved", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "You have 25 coffee runs.",
      meta,
      toolCalls: [],
      refs: new Map([["expense:144", {
        ref: "expense:144", kind: "expense" as const, label: "Coffee",
        href: "/groups/null?expense=144", recordId: 144, groupId: null,
      }]]),
      rounds: 1,
      durationMs: 5,
    });
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockResolvedValueOnce([]);
    const response = await POST(request("list every coffee run i've logged"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("error");
    expect(assistant.body).toContain("could not be saved");
  });

  it("withholds the answer when a compaction source is no longer accessible", async () => {
    mocks.maybeCompactConversation.mockResolvedValue({
      latest: {
        version: 1,
        throughMessageId: 4,
        summary: { version: 1 },
        sourceRefs: [{ ref: "expense:99", groupId: 7 }],
        summaryChars: 0,
        sourceMessageCount: 1,
        sourceChars: 0,
        createdAt: "2026-12-05T00:00:00Z",
      },
      compactedThisTurn: false,
      overheadMs: 0,
    });
    mocks.sourceRefsAccessible.mockResolvedValue(false);
    const response = await POST(request("what do I owe?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("error");
    expect(assistant.body).toContain("could not be saved");
  });

  it("drops an inaccessible optional person ref without blocking the answer", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Ben owes you $5.00 outside groups.",
      meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: ["person:1014"], ms: 1, error: null }],
      refs: new Map([["person:1014", {
        ref: "person:1014", kind: "person" as const, label: "Ben", href: "/people/1014", recordId: 1014, groupId: null,
      }]]),
      subjects: [{
        kind: "balance" as const, id: "b1014", person: { id: 1014, name: "Ben" }, scope: "outside_groups" as const,
        group: null, currency: "USD", direction: "owes_you" as const, amountCents: 500, contributing: [], groupBalancesHref: null,
      }],
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["group:7"]));
    const response = await POST(request("does Ben owe me anything?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
    expect(assistant.sourceRefs).not.toEqual(expect.arrayContaining([expect.objectContaining({ ref: "person:1014" })]));
    expect(assistant.ledgerCheck.subjects[0]).toMatchObject({ kind: "balance", person: { name: "Ben", linkable: false } });
  });

  it("keeps record and contribution subjects that are also source refs through route history load", async () => {
    const actualChat = await vi.importActual<typeof import("@/lib/ai-expense-chat")>("@/lib/ai-expense-chat");
    mocks.loadConversationMessages.mockImplementationOnce(actualChat.loadConversationMessages as never);
    mocks.accessibleRefs.mockImplementation(async (refs: { ref: string }[]) =>
      new Set(refs.filter((ref) => ref.ref !== "expense:14117" && !ref.ref.startsWith("person:")).map((ref) => ref.ref))
    );
    const subject = (id: number) => ({
      kind: "record" as const, id: `r${id}`, recordKind: "expense", recordId: id, title: "Dinner",
      date: "2026-12-05", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 5000,
      payer: { id: 2, name: "Ben" },
      shares: [{ person: { id: 1, name: "Mia" }, cents: 2500 }, { person: { id: 2, name: "Ben" }, cents: 2500 }],
      href: `/groups/7?expense=${id}`, receiptHref: null,
    });
    const balance = {
      kind: "balance" as const, id: "b2", person: { id: 2, name: "Ben" }, scope: "outside_groups" as const,
      group: null, currency: "USD", direction: "owes_you" as const, amountCents: 500,
      contributing: [{ kind: "payment", recordId: 566, title: "Payment from Ben", href: "/people/2?payment=566", amountCents: 500, currency: "USD" }],
      groupBalancesHref: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "Dinner was $50.00 and Ben owes you $5.00.",
      meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(),
      subjects: [subject(14116), subject(14117), balance],
      rounds: 1,
      durationMs: 5,
    });
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockImplementation(((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "Dinner was $50.00 and Ben owes you $5.00.", status: "complete",
          created_at: "2026-12-05T00:00:00Z", client_request_id: null, claim_expires_at: null,
          source_refs: [{ ref: "group:7", groupId: 7 }, { ref: "expense:14116", groupId: 7 }, { ref: "payment:566", groupId: null }],
          evidence_refs: [], evidence_links: [],
          ledger_check: { version: 2, subjects: [subject(14116), subject(14117), balance], hiddenCount: 0, unsupported: [] },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null, proposal_draft_json: null,
          proposal_json: null, proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 14116, group_id: 7 }]);
      if (text.includes("SELECT id, group_id FROM expenses")) return Promise.resolve([{ id: 14116, group_id: 7 }]);
      if (text.includes("SELECT s.id, s.group_id FROM settlements")) return Promise.resolve([{ id: 566, group_id: null }]);
      return Promise.resolve([]);
    }) as never);
    const response = await POST(request("what was my share of dinner?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.ledgerCheck.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "record", recordId: 14116 }),
      expect.objectContaining({ kind: "balance", contributing: [expect.objectContaining({ recordId: 566 })] }),
    ]));
    const json = await response.json();
    const check = json.messages[0].check;
    expect(check.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "record", recordId: 14116 }),
      expect.objectContaining({ kind: "balance", contributing: [expect.objectContaining({ recordId: 566 })] }),
    ]));
    expect(check.subjects).not.toEqual(expect.arrayContaining([expect.objectContaining({ recordId: 14117 })]));
  });

  it("sends recent user and assistant text and the new user turn", async () => {
    mocks.loadRouterWindow.mockResolvedValue([
      { role: "user", body: "who do I owe?", sourceRefs: [] },
      { role: "assistant", body: "You owe Ben 700 cents in Eaters.", sourceRefs: [{ ref: "group:9", groupId: 9 }] },
    ]);
    const response = await POST(request("what about Cat?"), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as { messages: { role: string; content: unknown }[] };
    expect(loopArgs.messages[0]).toMatchObject({ role: "system" });
    expect(loopArgs.messages.some((message) => message.role === "assistant" && String(message.content).includes("Not ledger data: You owe Ben 700 cents in Eaters."))).toBe(true);
    const current = loopArgs.messages.at(-1)!;
    expect(JSON.stringify(current.content)).toContain("what about Cat?");
    expect(mocks.loadRouterWindow).toHaveBeenCalledWith(4, null, 10, 20, 1, 7);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.sourceRefs).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "group:9", groupId: 9 },
    ]));
  });

  it("gives the tool loop the current text and the five most recent earlier user turns", async () => {
    const userBodies = ["one", "two", "three", "four", "five", "six", "seven"];
    mocks.loadRouterWindow.mockResolvedValueOnce(
      userBodies.flatMap((body, index) => [
        { role: "user", body, sourceRefs: [] },
        { role: "assistant", body: `reply ${index + 1}`, sourceRefs: [] },
      ])
    );
    const response = await POST(request("current turn"), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as {
      context: { userText?: string; receiptNotes?: string[] };
    };
    expect(loopArgs.context.userText).toBe("three\nfour\nfive\nsix\nseven\ncurrent turn");
    expect(loopArgs.context.receiptNotes).toEqual([]);
  });

  it("gives the tool loop the receipt note for an attached receipt", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "add this receipt", "11111111-1111-4111-8111-111111111111"), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as {
      context: { receiptNotes?: string[] };
    };
    expect(loopArgs.context.receiptNotes).toEqual([
      `receipt.png (image/png, ${png.length} bytes) is an attached receipt image.`,
    ]);
  });

  it("treats refs from the compaction summary sent to the model as turn dependencies", async () => {
    mocks.maybeCompactConversation.mockResolvedValue({
      latest: {
        id: 1,
        version: 1,
        throughMessageId: 5,
        summary: { schemaVersion: 1, activeTopic: "general", lastCounterpartyUserId: null, openIntent: "", userNotes: [] },
        sourceRefs: [{ ref: "expense:12", groupId: 7 }],
        summaryChars: 10,
        sourceMessageCount: 3,
        sourceChars: 100,
        createdAt: "x",
      },
      compactedThisTurn: false,
      overheadMs: 1,
    });
    const response = await POST(request("what about that expense?"), context);
    expect(response.status).toBe(200);
    const loopArgs = mocks.runToolLoop.mock.calls[0][0] as { context: { getTurnSourceRefs: () => { ref: string; groupId: number | null }[] } };
    expect(loopArgs.context.getTurnSourceRefs()).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:12", groupId: 7 },
    ]));
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.sourceRefs).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:12", groupId: 7 },
    ]));
  });

  it("drops a forged or unreturned marker from the stored body", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "You owe Ben 700 cents in Eaters. [[expense:999]]",
      meta,
      toolCalls: [],
      refs: new Map(),
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set());
    const response = await POST(request("why am i owed money"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("You owe Ben 700 cents in Eaters.");
    expect(assistant.evidenceLinks).toEqual([]);
  });

  it("stores a router failure as an error message without running a second turn", async () => {
    const { RouterError } = await import("@/lib/ai-router");
    mocks.runToolLoop.mockRejectedValue(new RouterError("The AI service could not be reached, so nothing was recorded. Please try again."));
    const response = await POST(request("why am i owed money"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({
      status: "error",
      body: "The AI service could not be reached, so nothing was recorded. Please try again.",
    });
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
  });

  it("returns tool audits and stores rounds and finish reason on a late router failure", async () => {
    const { RouterError } = await import("@/lib/ai-router");
    const audit = { round: 3, name: "search_records", args: { cursor: "abc" }, ok: true, rowCount: 10, refs: ["expense:1"], ms: 4, error: null };
    mocks.runToolLoop.mockRejectedValue(Object.assign(
      new RouterError("The AI service returned an empty reply, so nothing was recorded. Please try again.", 502),
      { toolCalls: [audit], rounds: 3, meta, finishReason: "length" }
    ));
    const response = await POST(request("list every coffee run i've logged, with the total count"), context);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.tools).toEqual([audit]);
    expect(json.route).toEqual({ ...meta, rounds: 3, finishReason: "length" });
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.routerMeta).toEqual({ ...meta, rounds: 3, finishReason: "length" });
    expect(assistant.status).toBe("error");
    expect(assistant.proposalDraftId).toBeNull();
  });

  it("stores an unfinished final round as a retryable error, not a complete answer", async () => {
    const { RouterError } = await import("@/lib/ai-router");
    mocks.runToolLoop.mockRejectedValue(Object.assign(
      new RouterError("The AI service could not finish checking your records, so nothing was recorded and no preview was created. Please try again.", 502),
      { toolCalls: [], rounds: 6, meta, finishReason: "tool_calls" }
    ));
    const response = await POST(request("list every coffee run"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({
      status: "error",
      body: "The AI service could not finish checking your records, so nothing was recorded and no preview was created. Please try again.",
    });
    expect(mocks.finalizeAssistantReply).toHaveBeenCalledTimes(1);
  });
});

describe("ledger breakdown route cases", () => {
  const dinner = {
    kind: "record" as const, id: "r5", recordKind: "expense", recordId: 5, title: "Dinner",
    date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 5000,
    payer: { id: 1, name: "Mia" },
    shares: [
      { person: { id: 1, name: "Mia" }, cents: 2000 },
      { person: { id: 2, name: "Ben" }, cents: 3000 },
    ],
    href: "/groups/7?expense=5", receiptHref: null,
  };

  it("shows the Dinner total and your share without a mismatch or correction", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Dinner was $50.00.", meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:5"], ms: 1, error: null }],
      refs: new Map(), subjects: [dinner], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:5"]));
    const response = await POST(request("what was my share of dinner?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
    expect(assistant.body).toBe("Dinner, $50.00, paid by Mia · Dec 4, Eaters; your share $20.00");
    expect(assistant.ledgerCheck).toMatchObject({ version: 2, subjects: [expect.objectContaining({
      kind: "record", amountCents: 5000,
      shares: expect.arrayContaining([expect.objectContaining({ cents: 2000, person: expect.objectContaining({ id: 1 }) })]),
    })] });
    expect(JSON.stringify(assistant.ledgerCheck)).not.toContain("mismatch");
  });

  it("keeps a Mia-paid Lunch record's real payer when the prose says Ben paid", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Ben paid $50.00 for Lunch.", meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:6"], ms: 1, error: null }],
      refs: new Map(), subjects: [{ ...dinner, id: "r6", recordId: 6, title: "Lunch", payer: { id: 1, name: "Mia" } }],
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:6"]));
    await POST(request("who paid for lunch?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
    expect(assistant.ledgerCheck.subjects[0]).toMatchObject({ kind: "record", payer: { id: 1, name: "Mia" } });
    expect(assistant.ledgerCheck).not.toHaveProperty("status");
  });

  it("shows both same-title Harbor records with their real amounts and certifies nothing", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Both were $46.37.", meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [
        { ...dinner, id: "r14093", recordId: 14093, title: "Harbor Lights Diner", amountCents: 4637 },
        { ...dinner, id: "r14094", recordId: 14094, title: "Harbor Lights Diner", amountCents: 5000 },
      ],
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:14093", "expense:14094"]));
    await POST(request("how much were the harbor dinners?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.ledgerCheck.subjects.map((subject: { amountCents: number }) => subject.amountCents).sort()).toEqual([4637, 5000]);
    expect(assistant.status).toBe("complete");
    expect(assistant.body).toContain("Harbor Lights Diner, $46.37, paid by Mia");
    expect(assistant.body).toContain("Harbor Lights Diner, $50.00, paid by Mia");
    expect(assistant.body).not.toContain("Both were $46.37");
  });
});

describe("canonical balance citations", () => {
  it("renders a cited balance with the subject's direction and counterparty", async () => {
    const balance = {
      kind: "balance" as const, id: "b123", person: { id: 2, name: "Bob" },
      scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
      direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "[[b123]]", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: ["person:2"], ms: 1, error: null }],
      refs: new Map([["person:2", {
        ref: "person:2", kind: "person" as const, label: "Bob", href: "/people/2", recordId: 2, groupId: null,
      }]]),
      subjects: [balance], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("You owe Bob $35.00 in Eaters");
    expect(assistant.ledgerCheck.subjects[0]).toMatchObject({ kind: "balance", direction: "you_owe", person: { name: "Bob" } });
    expect(assistant.ledgerCheck.unsupported).toEqual([]);
  });

  it("adds access-dropped subjects to the hidden count", async () => {
    const record = (id: number, title: string) => ({
      kind: "record" as const, id: `r${id}`, recordKind: "expense", recordId: id, title,
      date: "2026-12-01", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 1000,
      payer: { id: 1, name: "Mia" }, shares: [], href: `/groups/7?expense=${id}`, receiptHref: null,
    });
    mocks.runToolLoop.mockResolvedValue({
      content: "One was $10.00 and Two was $10.00.", meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [record(1, "One"), record(2, "Two")], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:1"]));
    await POST(request("what were those?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.ledgerCheck.hiddenCount).toBe(1);
  });

  it("drops a direction-reversed model sentence and writes the typed direction", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Bob owes you $35.00.", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: [], ms: 1, error: null }],
      refs: new Map(),
      subjects: [{
        kind: "balance" as const, id: "b123", person: { id: 2, name: "Bob" },
        scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
        direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
      }],
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).not.toContain("Bob owes you $35.00");
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters");
    expect(assistant.ledgerCheck.unsupported).toEqual([]);
  });
});

describe("real tool-loop ledger replay", () => {
  function summaryResult(byCurrency: { currency: string; count: number; total_cents: number }[], rows: Record<string, unknown>[]) {
    return [{
      match_count: byCurrency.reduce((sum, entry) => sum + entry.count, 0),
      by_currency: byCurrency,
      all_refs: rows,
    }];
  }

  function reply(content: string, toolCalls: { id: string; name: string; args: Record<string, unknown> }[] = []) {
    const calls = toolCalls.map((entry) => ({
      id: entry.id, type: "function" as const, function: { name: entry.name, arguments: JSON.stringify(entry.args) },
    }));
    return {
      content,
      toolCalls: calls,
      finishReason: calls.length > 0 ? "tool_calls" : "stop",
      meta,
      message: { role: "assistant" as const, content, ...(calls.length > 0 ? { tool_calls: calls } : {}) },
    };
  }

  async function installRealLoop() {
    const actualTools = await vi.importActual<typeof import("@/lib/ai-tools")>("@/lib/ai-tools");
    const actualLoop = await vi.importActual<typeof import("@/lib/ai-tool-loop")>("@/lib/ai-tool-loop");
    mocks.executeTool.mockImplementation(actualTools.executeTool as never);
    mocks.runToolLoop.mockImplementation(actualLoop.runToolLoop as never);
    mocks.accessibleRefs.mockImplementation(async (refs: { ref: string }[]) => new Set(refs.map((ref) => ref.ref)));
  }

  it("checks the Orbit reply through the route with search and summary facts", async () => {
    await installRealLoop();
    const summaryRows = Array.from({ length: 55 }, (_, index) => ({
      id: index + 1,
      title: `Orbit note ${String(index + 1).padStart(2, "0")}`,
      date: "2026-11-20",
      amount_cents: 101 + index,
      currency: "USD",
      group_id: 23,
      group_name: "Orbit",
    }));
    const searchIds = [...Array.from({ length: 19 }, (_, index) => index + 1), 54, 55];
    const searchRows = searchIds.map((id) => ({
      id,
      group_id: 23,
      group_name: "Orbit",
      title: `Orbit note ${String(id).padStart(2, "0")}`,
      amount_cents: 100 + id,
      currency: "USD",
      converted_cents: 100 + id,
      date: "2026-11-20",
      payer_id: 1,
      payer_name: "Mia",
      split_method: "equal",
      notes: "",
      total_count: 21,
      matched: [],
    }));
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockImplementation(((strings: TemplateStringsArray) => {
      const statement = strings.join("?");
      if (statement.includes("COUNT(*) OVER()")) return Promise.resolve(searchRows);
      if (statement.includes("match_count") && statement.includes("measure_cents") && statement.includes("FROM expenses e")) {
        return Promise.resolve(summaryResult([{ currency: "USD", count: 55, total_cents: 7040 }], summaryRows));
      }
      if (statement.includes("WHERE e.id = ANY")) {
        return Promise.resolve(summaryRows.map((row) => ({ id: row.id, group_id: row.group_id, group_name: row.group_name })));
      }
      return Promise.resolve([]);
    }) as never);
    const answer = "All 55 Orbit note expenses add up to $70.40 USD. That's the full cost of the expenses, not your share. They're all in the Orbit group, dated November 20, 2026. They run from Orbit note 1 to Orbit note 55, each costing between $1.01 and $1.55.";
    mocks.callRouter
      .mockResolvedValueOnce(reply("", [
        { id: "s1", name: "search_records", args: { query: "orbit", kind: "all", limit: 50 } },
        { id: "s2", name: "summarize_records", args: { query: "orbit", kind: "all", measure: "total_spend" } },
      ]))
      .mockResolvedValueOnce(reply(answer));
    const response = await POST(request("how much do all the orbit notes add up to?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Total spend: $70.40 across 55 records");
    expect(assistant.body).not.toContain("$70.40 USD");
    expect(assistant.ledgerCheck.version).toBe(2);
    expect(assistant.ledgerCheck.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "total_spend", amountCents: 7040, currency: "USD", count: 55 }),
      expect.objectContaining({ kind: "record", recordKind: "expense", amountCents: 101 }),
      expect.objectContaining({ kind: "record", recordKind: "expense", amountCents: 155 }),
    ]));
  });

  it("checks the Zircon reply through the route with member rows", async () => {
    await installRealLoop();
    const summaryRows = [
      { id: 401, title: "Zircon cafe", date: "2026-11-20", amount_cents: 3000, currency: "USD", group_id: 7, group_name: "Eaters" },
      { id: 402, title: "Zircon taxi", date: "2026-11-20", amount_cents: 1000, currency: "USD", group_id: 7, group_name: "Eaters" },
      { id: 403, title: "Zircon tea", date: "2026-11-22", amount_cents: 2250, currency: "CAD", group_id: 8, group_name: "Toronto" },
    ];
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockImplementation(((strings: TemplateStringsArray) => {
      const statement = strings.join("?");
      if (statement.includes("match_count") && statement.includes("measure_cents") && statement.includes("FROM expenses e")) {
        return Promise.resolve(summaryResult([
          { currency: "USD", count: 2, total_cents: 4000 },
          { currency: "CAD", count: 1, total_cents: 2250 },
        ], summaryRows));
      }
      if (statement.includes("WHERE e.id = ANY")) {
        return Promise.resolve(summaryRows.map((row) => ({ id: row.id, group_id: row.group_id, group_name: row.group_name })));
      }
      return Promise.resolve([]);
    }) as never);
    const answer = `Your 3 Zircon expenses come to two separate totals, one per currency. These are full expense amounts, not your share.

- USD: $40.00 across 2 expenses, Zircon cafe and Zircon taxi. Both are from November 20 in Eaters.
- CAD: CA$22.50 for 1 expense, Zircon tea on November 22.

I can't give one combined figure because these totals are in different currencies, and I don't convert between them.`;
    mocks.callRouter
      .mockResolvedValueOnce(reply("", [
        { id: "z1", name: "summarize_records", args: { query: "zircon", kind: "all", measure: "total_spend" } },
      ]))
      .mockResolvedValueOnce(reply(answer));
    const response = await POST(request("what's the combined bill for every zircon expense across all my groups?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Total spend: $40.00 in Eaters across 2 records");
    expect(assistant.body).toContain("Total spend: CA$22.50 in Toronto across 1 record");
    expect(assistant.body).not.toContain("$40.00 across 2 expenses");
    expect(assistant.ledgerCheck.version).toBe(2);
    expect(assistant.ledgerCheck.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "total_spend", amountCents: 4000, currency: "USD", count: 2 }),
      expect.objectContaining({ kind: "aggregate", measure: "total_spend", amountCents: 2250, currency: "CAD", count: 1 }),
    ]));
  });
});

describe("marker-free evidence links and proposals", () => {
  it("stores links from matched fact evidence without citation markers", async () => {
    const subjects = [{
      kind: "record" as const,
      id: "r21",
      recordKind: "expense",
      recordId: 21,
      title: "Gym day pass",
      date: "2026-12-01",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 5000,
      payer: { id: 3, name: "Cat" },
      shares: [],
      href: "/groups/7?expense=21",
      receiptHref: null,
    }];
    mocks.runToolLoop.mockResolvedValue({
      content: "Gym day pass was $50.00.",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 1, refs: ["expense:21"], ms: 4, error: null }],
      refs: new Map([["expense:21", {
        ref: "expense:21", kind: "expense" as const, label: "Gym day pass",
        href: "/groups/7?expense=21", recordId: 21, groupId: 7, groupName: "Eaters",
      }]]),
      subjects,
      proposedDraftId: null,
      rounds: 2,
      durationMs: 9,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:21"]));
    const response = await POST(request("what was the gym day pass?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.evidenceLinks).toEqual([expect.objectContaining({
      kind: "expense",
      href: "/groups/7?expense=21",
      recordId: 21,
      label: "Gym day pass",
    })]);
    expect(assistant.ledgerCheck.subjects).toEqual([expect.objectContaining({ kind: "record", recordId: 21 })]);
  });

  it("stores the proposing draft id on the assistant message", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Here is a draft for Coffee at $18.50.",
      meta,
      toolCalls: [{ round: 1, name: "propose_expense_draft", args: {}, ok: true, rowCount: 1, refs: [], ms: 4, error: null }],
      refs: new Map(),
      facts: [],
      proposedDraftId: 9,
      rounds: 2,
      durationMs: 9,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set());
    const response = await POST(request("propose coffee"), context);
    expect(response.status).toBe(200);
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.proposalDraftId).toBe(9);
  });

  it("stores a link for a quoted group message the tools returned", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Ben said: \"meet at the lighthouse cafe before brunch\"",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 1, refs: ["message:93"], ms: 4, error: null }],
      refs: new Map([["message:93", {
        ref: "message:93", kind: "message" as const, label: "Message in Eaters (2026-12-06)",
        href: "/groups/7?tab=chat&message=93", recordId: 93, groupId: 7, groupName: "Eaters",
        body: "meet at the lighthouse cafe before brunch",
      }]]),
      facts: [],
      proposedDraftId: null,
      rounds: 2,
      durationMs: 9,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["message:93"]));
    const response = await POST(request("did anyone mention the lighthouse?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.evidenceLinks).toEqual([expect.objectContaining({
      kind: "message",
      href: "/groups/7?tab=chat&message=93",
      recordId: 93,
    })]);
  });

  it("stores the ledger subject without grading the prose", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Eaters: Ben owes you $38.34.",
      meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: ["person:2"], ms: 4, error: null }],
      refs: new Map([["person:2", personRef]]),
      subjects: [{
        kind: "balance" as const, id: "b2", person: { id: 2, name: "Ben" }, scope: "group" as const,
        group: { id: 7, name: "Eaters" }, currency: "USD", direction: "owes_you" as const,
        amountCents: 3834, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
      }],
      proposedDraftId: null,
      rounds: 2,
      durationMs: 9,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    const response = await POST(request("what do I owe in Eaters?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
    expect(assistant.ledgerCheck.subjects).toEqual([expect.objectContaining({ kind: "balance", amountCents: 3834 })]);
    expect(assistant.ledgerCheck).not.toHaveProperty("status");
  });
});

describe("client request idempotency", () => {
  const clientRequestId = "11111111-1111-4111-8111-111111111111";

  it("returns the stored turn for a replayed clientRequestId without running a second turn", async () => {
    mocks.claimUserMessage.mockResolvedValueOnce({ id: 10, claimed: false, requestState: "running", retryAfterMs: 120_000 });
    mocks.findClientRequestReply.mockResolvedValueOnce(22);
    const response = await POST(requestWith({ body: "coffee", clientRequestId }), context);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.idempotent).toBe(true);
    expect(mocks.runToolLoop).not.toHaveBeenCalled();
    expect(mocks.appendMessage).not.toHaveBeenCalled();
  });

  it("reports a still-running turn as pending", async () => {
    mocks.claimUserMessage.mockResolvedValueOnce({ id: 10, claimed: false, requestState: "running", retryAfterMs: 120_000 });
    mocks.findClientRequestReply.mockResolvedValueOnce(null);
    const response = await POST(requestWith({ body: "coffee", clientRequestId }), context);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "pending", clientRequestId, retryAfterMs: 120_000 });
    expect(mocks.runToolLoop).not.toHaveBeenCalled();
  });

  it("stores the same clientRequestId on the claimed user and reply rows", async () => {
    const response = await POST(requestWith({ body: "coffee", clientRequestId }), context);
    expect(response.status).toBe(200);
    expect(mocks.claimUserMessage).toHaveBeenCalledWith(expect.objectContaining({ conversationId: 4, body: "coffee", clientRequestId }));
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.clientRequestId).toBe(clientRequestId);
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
  });

  it("rejects different body content for an existing clientRequestId without running a turn", async () => {
    mocks.loadStoredRequest.mockResolvedValueOnce({ id: 10, body: "coffee", attachments: [] });
    mocks.storedRequestMatches.mockReturnValueOnce(false);
    const response = await POST(requestWith({ body: "tea", clientRequestId }), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This request was already sent with different content." });
    expect(mocks.claimUserMessage).not.toHaveBeenCalled();
    expect(mocks.runToolLoop).not.toHaveBeenCalled();
  });

  it("rejects different attachment bytes for an existing clientRequestId", async () => {
    mocks.loadStoredRequest.mockResolvedValueOnce({
      id: 10, body: "coffee",
      attachments: [{ filename: "a.png", mime: "image/png", sizeBytes: 4, data: Buffer.from("aaaa") }],
    });
    mocks.storedRequestMatches.mockReturnValueOnce(false);
    const response = await POST(requestWith({ body: "coffee", clientRequestId }), context);
    expect(response.status).toBe(409);
  });

  it("inserts only the attachments missing from a partially stored set on retry", async () => {
    const first = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const second = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6]);
    mocks.loadStoredRequest.mockResolvedValueOnce({
      id: 10,
      body: "coffee",
      attachments: [{ filename: "a.png", mime: "image/png", sizeBytes: first.length, data: first }],
    });
    const response = await POST(requestWithFiles([
      { name: "a.png", type: "image/png", bytes: first },
      { name: "b.png", type: "image/png", bytes: second },
    ], "coffee", clientRequestId), context);
    expect(response.status).toBe(200);
    expect(mocks.insertChatAttachment).toHaveBeenCalledTimes(1);
    expect(mocks.insertChatAttachment).toHaveBeenCalledWith(expect.objectContaining({ filename: "b.png" }));
    expect(mocks.storedRequestMatches).toHaveBeenCalledWith(
      expect.objectContaining({ body: "coffee" }),
      "coffee",
      expect.arrayContaining([
        expect.objectContaining({ filename: "a.png" }),
        expect.objectContaining({ filename: "b.png" }),
      ])
    );
  });
});

describe("structural search coverage", () => {
  it("appends how many of how many a non-exhaustive search covered", async () => {
    mocks.runToolLoop.mockResolvedValueOnce({
      content: "You logged 50 coffee runs.",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 50, refs: [], ms: 4, error: null }],
      refs: new Map(),
      facts: [],
      searchCoverage: [{ signature: "hash", query: "coffee", kind: "expense", total: 55, covered: 50, exhaustive: false }],
      rounds: 1,
      durationMs: 5,
    });
    const response = await POST(request("how many coffee runs?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("50 of 55");
  });

  it("merges first-pass and repair coverage into the saved answer", async () => {
    mocks.runToolLoop.mockResolvedValueOnce({
      content: "Eaters: Ben owes you $38.34.",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 8, refs: [], ms: 4, error: null }],
      refs: new Map(),
      subjects: [],
      searchCoverage: [
        { signature: "first", query: "rent", kind: "expense", total: 10, covered: 8, exhaustive: false },
        { signature: "second", query: "dinner", kind: "payment", total: 4, covered: 3, exhaustive: false },
      ],
      rounds: 2,
      durationMs: 9,
    });
    const response = await POST(request("what do I owe in Eaters?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain('Search coverage for "rent": 8 of 10 expense records covered; more exist.');
    expect(assistant.body).toContain('Search coverage for "dinner": 3 of 4 payment records covered; more exist.');
  });


  it("cancels a draft proposed this turn when the answer cannot be stored", async () => {
    mocks.runToolLoop.mockResolvedValueOnce({
      content: "Here is a preview.",
      meta,
      toolCalls: [],
      refs: new Map([["expense:144", {
        ref: "expense:144", kind: "expense" as const, label: "Coffee",
        href: "/groups/null?expense=144", recordId: 144, groupId: null,
      }]]),
      facts: [],
      proposedDraftId: 9,
      rounds: 1,
      durationMs: 5,
    });
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockResolvedValueOnce([]);
    const response = await POST(request("propose coffee"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("error");
    expect(assistant.body).toContain("could not be saved");
  });
});

describe("ledger subject hydration at store time", () => {
  it("fills payer and every share for a selected summarize record with one batched query", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "The total in Tie is $30.00. Tie bus 5 was $30.00.",
      meta,
      toolCalls: [{ round: 1, name: "summarize_records", args: {}, ok: true, rowCount: 1, refs: ["expense:14157"], ms: 1, error: null }],
      refs: new Map([["expense:14157", {
        ref: "expense:14157", kind: "expense" as const, label: "Tie bus 5 (2026-12-02)",
        href: "/groups/7?expense=14157", recordId: 14157, groupId: 7, groupName: "Eaters",
      }]]),
      subjects: [
        { kind: "aggregate" as const, id: "a3000", measure: "total_spend" as const, payer: null, scope: "all" as const, group: null, currency: "USD", amountCents: 3000, count: 1, records: [] },
        { kind: "record" as const, id: "r14157", recordKind: "expense", recordId: 14157, title: "Tie bus 5", date: "2026-12-02", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3000, payer: null, shares: [], href: "/groups/7?expense=14157", receiptHref: null },
      ],
      rounds: 1,
      durationMs: 5,
    });
    const { sql } = await import("@/lib/db");
    vi.mocked(sql).mockImplementation(((strings: TemplateStringsArray) => {
      const statement = strings.join("?");
      if (statement.includes("AS expense_id")) {
        return Promise.resolve([
          { expense_id: 14157, payer_id: 1, payer_name: "Mia", payer_username: "mia", share_user_id: 1, share_name: "Mia", share_username: "mia", share_cents: 1000 },
          { expense_id: 14157, payer_id: 1, payer_name: "Mia", payer_username: "mia", share_user_id: 2, share_name: "Ben", share_username: "ben", share_cents: 2000 },
        ]);
      }
      return Promise.resolve([]);
    }) as never);
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:14157", "person:1", "person:2"]));
    await POST(request("what is the total in Tie?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    const record = assistant.ledgerCheck.subjects.find((subject: { kind: string }) => subject.kind === "record");
    expect(record).toMatchObject({
      kind: "record",
      recordId: 14157,
      payer: expect.objectContaining({ id: 1, name: "Mia" }),
      shares: [
        expect.objectContaining({ cents: 1000, person: expect.objectContaining({ id: 1 }) }),
        expect.objectContaining({ cents: 2000, person: expect.objectContaining({ id: 2 }) }),
      ],
      href: "/groups/7?expense=14157",
    });
  });
});

describe("required turn records at save", () => {
  it("withholds the answer when an expense read this turn becomes inaccessible", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Coffee was $5.00.",
      meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:5"], ms: 1, error: null }],
      refs: new Map([["expense:5", {
        ref: "expense:5", kind: "expense" as const, label: "Coffee", href: "/groups/7?expense=5",
        recordId: 5, groupId: 7,
      }]]),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    mocks.sourceRefsAccessible.mockImplementation(async (refs: { ref: string }[]) =>
      !refs.some((ref) => ref.ref === "expense:5")
    );
    const response = await POST(request("what did coffee cost?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("error");
    expect(assistant.body).toContain("could not be saved");
  });

  it("drops only an inaccessible person while keeping two accessible expenses", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Coffee and lunch came to $12.00.",
      meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 2, refs: ["expense:5", "expense:6"], ms: 1, error: null }],
      refs: new Map([
        ["expense:5", { ref: "expense:5", kind: "expense" as const, label: "Coffee", href: "/groups/7?expense=5", recordId: 5, groupId: 7 }],
        ["expense:6", { ref: "expense:6", kind: "expense" as const, label: "Lunch", href: "/groups/7?expense=6", recordId: 6, groupId: 7 }],
        ["person:2", { ref: "person:2", kind: "person" as const, label: "Ben", href: "/people/2", recordId: 2, groupId: null }],
      ]),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:5", "expense:6", "group:7"]));
    const response = await POST(request("what did we spend?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
    expect(assistant.sourceRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "expense:5", groupId: 7 }),
      expect.objectContaining({ ref: "expense:6", groupId: 7 }),
    ]));
    expect(assistant.sourceRefs).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "person:2" }),
    ]));
  });

  it("saves when an earlier history person source is no longer visible", async () => {
    mocks.loadRouterWindow.mockResolvedValue([{
      role: "assistant",
      body: "Ben owes you $5.00.",
      sourceRefs: [{ ref: "person:2", groupId: null }],
    }]);
    mocks.sourceRefsAccessible.mockImplementation(async (refs: { ref: string }[]) =>
      !refs.some((ref) => ref.ref.startsWith("person:"))
    );
    const response = await POST(request("and now?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.status).toBe("complete");
  });

  it("does not grade or list unseen model money when the turn read no records", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "The total is $12.00.",
      meta,
      toolCalls: [],
      refs: new Map(),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    const response = await POST(request("how much is left?"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("The amount was not shown because it was not read from the ledger.");
    expect(assistant.body).not.toContain("$12.00");
    expect(assistant.ledgerCheck).toBeNull();
  });

  it("keeps receipt line items and totals when the turn read no ledger records", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    mocks.runToolLoop.mockResolvedValue({
      content: "Harbor Lights Diner\nDate: Dec 4\nLine items:\n- Tacos $12.00\n- Coffee $3.50\nSubtotal $15.50\nTax $1.24\nTotal $16.74",
      meta,
      toolCalls: [],
      refs: new Map(),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt", "11111111-1111-4111-8111-111111111111"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Coffee $3.50");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.body).not.toContain("The amount was not shown because it was not read from the ledger.");
    expect(assistant.ledgerCheck).toMatchObject({
      subjects: [],
      receiptRead: true,
      answer: { facts: [], hiddenCount: 0 },
    });
  });

  it("keeps receipt line items when the same turn proposes a draft", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    mocks.runToolLoop.mockResolvedValue({
      content: "Harbor Lights Diner\nLine items:\n- Tacos $12.00\n- Coffee $3.50\nTotal $16.74",
      meta,
      toolCalls: [{ round: 1, name: "propose_expense_draft", args: {}, ok: true, rowCount: 1, refs: [], ms: 1, error: null }],
      refs: new Map(),
      subjects: [],
      proposedDraftId: 9,
      rounds: 2,
      durationMs: 5,
    });
    mocks.loadActiveDraft.mockResolvedValue({
      id: 9,
      fields: { title: "Harbor Lights Diner", amountCents: 1674, currency: "USD", date: "2026-12-04", payerId: 1, participants: [{ userId: 1 }] },
      sourceRefs: [],
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["group:7"]));
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt", "11111111-1111-4111-8111-111111111111"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Coffee $3.50");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.body).not.toContain("The amount was not shown because it was not read from the ledger.");
    expect(assistant.ledgerCheck).toMatchObject({
      subjects: [],
      draftAmount: { amountCents: 1674, currency: "USD" },
      receiptRead: true,
    });
  });

  it("still enforces ledger facts when a receipt turn reads ledger records", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const lunch = {
      kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
      date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "Receipt line items:\n- Tacos $12.00\nTotal $16.74",
      meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:9"], ms: 1, error: null }],
      refs: new Map([["expense:9", {
        ref: "expense:9", kind: "expense" as const, label: "Lunch", href: "/groups/7?expense=9",
        recordId: 9, groupId: 7,
      }]]),
      subjects: [lunch],
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:1", "group:7"]));
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt", "11111111-1111-4111-8111-111111111111"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Mia");
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.ledgerCheck).toMatchObject({
      subjects: [expect.objectContaining({ recordId: 9 })],
    });
    expect(assistant.ledgerCheck.receiptRead).toBe(true);
  });

  it("strips an unverified ledger claim from a pure receipt reply", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    mocks.runToolLoop.mockResolvedValue({
      content: "Harbor Lights Diner\nLine items:\n- Tacos $12.00\n- Coffee $3.50\nTotal $16.74\nYou owe Bob $50.00.",
      meta,
      toolCalls: [],
      refs: new Map(),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt", "22222222-2222-4222-8222-222222222222"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Coffee $3.50");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.body).not.toContain("You owe Bob $50.00");
    expect(assistant.body).toContain("The amount was not shown because it was not read from the ledger.");
    expect(assistant.ledgerCheck).toMatchObject({ subjects: [], receiptRead: true });
    expect(assistant.ledgerCheck.answer.note).toContain("Tacos $12.00");
    expect(assistant.ledgerCheck.answer.note).not.toContain("You owe Bob");
  });

  it("keeps printed receipt details beside verified ledger facts on a mixed question", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const lunch = {
      kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
      date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "Receipt:\n- Tacos $12.00\nTotal $16.74\nYou owe Bob $50.00.",
      meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:9"], ms: 1, error: null }],
      refs: new Map([["expense:9", {
        ref: "expense:9", kind: "expense" as const, label: "Lunch", href: "/groups/7?expense=9",
        recordId: 9, groupId: 7,
      }]]),
      subjects: [lunch],
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:1", "group:7"]));
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt and what do I owe Bob?", "33333333-3333-4333-8333-333333333333"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Mia");
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.body).not.toContain("You owe Bob $50.00");
    expect(assistant.ledgerCheck).toMatchObject({
      subjects: [expect.objectContaining({ recordId: 9 })],
      receiptRead: true,
    });
    expect(assistant.ledgerCheck.answer.note).toContain("Tacos $12.00");
    expect(assistant.ledgerCheck.answer.note).not.toContain("You owe Bob");
  });
});

describe("server-written ledger answers", () => {
  const record = (id: number, title: string, amountCents: number, payerId: number, payerName: string) => ({
    kind: "record" as const, id: `r${id}`, recordKind: "expense", recordId: id, title,
    date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents,
    payer: { id: payerId, name: payerName }, shares: [], href: `/groups/7?expense=${id}`, receiptHref: null,
  });
  const balance = {
    kind: "balance" as const, id: "b123", person: { id: 2, name: "Bob" },
    scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
    direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
  };

  it("never shows or saves a reversed model debt even when a record amount matches", async () => {
    const lunch = record(9, "Lunch", 3500, 1, "Mia");
    mocks.runToolLoop.mockResolvedValue({
      content: "Here is what I found. Lunch cost $35.00. Bob owes you $35.00.", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch, balance], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).not.toContain("Here is what I found.");
    expect(assistant.body).not.toContain("Bob owes you $35.00");
    expect(assistant.body).not.toContain("Lunch cost $35.00");
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters");
    expect(assistant.body).toContain("Lunch, $35.00, paid by Mia");
    expect(assistant.ledgerCheck.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "balance", direction: "you_owe" }),
      expect.objectContaining({ kind: "record", recordId: 9, payer: expect.objectContaining({ name: "Mia" }) }),
    ]));
  });

  it("writes each cited fact where its marker sits", async () => {
    const lunch = record(11, "Lunch", 3500, 1, "Mia");
    const b1 = { ...balance, id: "b1", amountCents: 3500 };
    mocks.runToolLoop.mockResolvedValue({
      content: "Here is where you stand. [[b1]] That comes from [[expense:11]].", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [b1, lunch], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:11", "person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters");
    expect(assistant.body).toContain("Lunch, $35.00, paid by Mia");
    expect(assistant.body).not.toContain("Here is where you stand.");
  });

  it("includes your share in the fallback record fact", async () => {
    const lunch = {
      ...record(9, "Lunch", 3500, 2, "Bob"),
      date: "2026-12-03",
      shares: [
        { person: { id: 1, name: "Alice" }, cents: 1200 },
        { person: { id: 2, name: "Bob" }, cents: 2300 },
      ],
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "Your share was $12.00. [[expense:9]]", meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:9"], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:1", "person:2", "group:7"]));
    await POST(request("what was my share of lunch?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Bob · Dec 3, Eaters; your share $12.00");
  });

  it("writes the cited facts and saves them for reload", async () => {
    const lunch = record(9, "Lunch", 3500, 1, "Mia");
    mocks.runToolLoop.mockResolvedValue({
      content: `Here are the details. [[${balance.id}]] [[expense:9]]`, meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch, balance], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters");
    expect(assistant.body).toContain("Lunch, $35.00, paid by Mia");
    expect(assistant.ledgerCheck.subjects).toHaveLength(2);
  });

  it("writes each record's own payer when the prose swaps two payers", async () => {
    const pia = record(1, "Harbor Lights Diner", 4637, 5, "Pia");
    const quinn = record(2, "Harbor Lights Diner", 5000, 6, "Quinn");
    mocks.runToolLoop.mockResolvedValue({
      content: "Pia paid $50.00 and Quinn paid $46.37.", meta,
      toolCalls: [{ round: 1, name: "search_records", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [pia, quinn], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:1", "expense:2", "person:5", "person:6", "group:7"]));
    await POST(request("who paid what?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).not.toContain("Pia paid $50.00");
    expect(assistant.body).toContain("Harbor Lights Diner, $46.37, paid by Pia");
    expect(assistant.body).toContain("Harbor Lights Diner, $50.00, paid by Quinn");
  });

  it("writes what-if facts as hypothetical with both directions and never as current", async () => {
    const current = { ...balance, id: "bcurrent", amountCents: 2249 };
    const hypoOwe = {
      ...balance, id: "bhypo", amountCents: 1249, direction: "you_owe" as const, hypothetical: true,
    };
    const hypoOwed = {
      ...balance, id: "bhypo2", amountCents: 1749, direction: "owes_you" as const, hypothetical: true,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: `Now [[${current.id}]], if this changed [[${hypoOwe.id}]] and [[${hypoOwed.id}]].`, meta,
      toolCalls: [{ round: 1, name: "what_if", args: {}, ok: true, rowCount: 3, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [current, hypoOwe, hypoOwed], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    await POST(request("what if I paid Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("You owe Bob $22.49 in Eaters");
    expect(assistant.body).toContain("What-if: you would owe Bob $12.49 in Eaters · not in your ledger");
    expect(assistant.body).toContain("What-if: Bob would owe you $17.49 in Eaters · not in your ledger");
    expect(assistant.ledgerCheck.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "balance", hypothetical: true, direction: "owes_you" }),
    ]));
  });
});


describe("clarifying questions keep the user's own amount", () => {
  it("repeats a user-given amount in a question without presenting it as a ledger fact", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Did you mean $20.00 for lunch?", meta, toolCalls: [], refs: new Map(),
      subjects: [], rounds: 1, durationMs: 5,
    });
    await POST(request("lunch was $20"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("Did you mean $20.00 for lunch?");
    expect(assistant.ledgerCheck).toBeNull();
  });

  it("keeps a clarifying question for a bare 20", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Did you mean $20.00 for dinner?", meta, toolCalls: [], refs: new Map(),
      subjects: [], rounds: 1, durationMs: 5,
    });
    await POST(request("I paid 20 for dinner"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("Did you mean $20.00 for dinner?");
  });

  it("keeps a clarifying question for a CAD draft amount", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Did you mean CA$20.00 for dinner?", meta, toolCalls: [], refs: new Map(),
      subjects: [], rounds: 1, durationMs: 5,
    });
    await POST(request("I paid 20 CAD for dinner"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toBe("Did you mean CA$20.00 for dinner?");
  });
});

describe("draft answers keep the typed draft amount", () => {
  it("keeps the amount the draft stores without treating it as a ledger fact", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Here is a draft for Coffee at $18.50.", meta,
      toolCalls: [{ round: 1, name: "propose_expense_draft", args: {}, ok: true, rowCount: 1, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [], proposedDraftId: 9, rounds: 2, durationMs: 5,
    });
    mocks.loadActiveDraft.mockResolvedValue({
      id: 9,
      fields: { title: "Coffee", amountCents: 1850, currency: "USD", date: "2026-12-06", payerId: 1, participants: [{ userId: 1 }] },
      sourceRefs: [],
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["group:7"]));
    await POST(request("propose coffee"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("$18.50");
    expect(assistant.ledgerCheck).toMatchObject({ draftAmount: { amountCents: 1850, currency: "USD" } });
    expect(assistant.ledgerCheck.subjects).toEqual([]);
  });
});

describe("structured compose answers", () => {
  const balance = {
    kind: "balance" as const, id: "b1", person: { id: 2, name: "Bob" },
    scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
    direction: "you_owe" as const, amountCents: 3500,
    contributing: [{ kind: "expense", recordId: 9, title: "Lunch", href: "/groups/7?expense=9", amountCents: 3500, currency: "USD", date: "2026-12-03" }],
    groupBalancesHref: "/groups/7?tab=balances",
  };
  const hypo = { ...balance, id: "b2", amountCents: 1200, hypothetical: true };

  it("ends a contradicted fallback with the correct direction only", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Bob owes you money for lunch. [[b1]]", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [balance], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters");
    expect(assistant.body).not.toContain("Bob owes you money");
  });

  it("shows data-backed reason records and a what-if, then saves them", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "unused prose", meta,
      toolCalls: [{ round: 1, name: "compose_answer", args: {}, ok: true, rowCount: 3, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [balance, hypo],
      composedAnswer: {
        note: "Here is the picture.",
        facts: [
          { subjectId: "b1", text: "You owe Bob $35.00 in Eaters." },
          { subjectId: "b1", text: "Lunch on Dec 3: $35.00" },
          { subjectId: "b2", text: "What-if: you would owe Bob $12.00 in Eaters · not in your ledger." },
        ],
        hiddenCount: 0, subjectIds: ["b1", "b2"],
      },
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7", "expense:9"]));
    await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Here is the picture.");
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters.");
    expect(assistant.body).toContain("Lunch on Dec 3: $35.00");
    expect(assistant.body).toContain("What-if: you would owe Bob $12.00 in Eaters");
    expect(assistant.ledgerCheck.answer).toMatchObject({ note: "Here is the picture." });
    expect(assistant.ledgerCheck.answer.facts).toHaveLength(3);
  });

  it("counts facts hidden by access and leaves no broken sentence", async () => {
    const missing = {
      kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
      date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "unused", meta,
      toolCalls: [{ round: 1, name: "compose_answer", args: {}, ok: true, rowCount: 2, refs: [], ms: 1, error: null }],
      refs: new Map(), subjects: [balance, missing],
      composedAnswer: {
        note: "", facts: [
          { subjectId: "b1", text: "You owe Bob $35.00 in Eaters." },
          { subjectId: "r9", text: "Lunch on Dec 3: $35.00" },
        ], hiddenCount: 0, subjectIds: ["b1", "r9"],
      },
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7"]));
    const response = await POST(request("what do I owe Bob?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("1 fact hidden.");
    expect(assistant.body).not.toContain("Lunch on Dec 3: $35.00");
    expect(assistant.ledgerCheck.hiddenCount).toBe(1);
    expect(response.status).toBe(200);
  });

  it("keeps the printed receipt note beside structured ledger facts", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const lunch = {
      kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
      date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    };
    mocks.runToolLoop.mockResolvedValue({
      content: "unused", meta,
      toolCalls: [{ round: 1, name: "compose_answer", args: {}, ok: true, rowCount: 1, refs: ["expense:9"], ms: 1, error: null }],
      refs: new Map([["expense:9", {
        ref: "expense:9", kind: "expense" as const, label: "Lunch", href: "/groups/7?expense=9",
        recordId: 9, groupId: 7,
      }]]),
      subjects: [lunch],
      composedAnswer: {
        note: "Printed receipt:\n- Tacos $12.00\nTotal $16.74\nYou owe Bob $50.00.",
        facts: [{ subjectId: "r9", text: "Lunch, $35.00, paid by Bob · Dec 3, Eaters" }],
        hiddenCount: 0,
        subjectIds: ["r9"],
      },
      rounds: 1,
      durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "person:2", "group:7"]));
    const response = await POST(requestWithFiles([
      { name: "receipt.png", type: "image/png", bytes: png },
    ], "Read this receipt and what did lunch cost?", "44444444-4444-4444-8444-444444444444"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Bob");
    expect(assistant.body).toContain("Tacos $12.00");
    expect(assistant.body).toContain("Total $16.74");
    expect(assistant.body).not.toContain("You owe Bob $50.00");
    expect(assistant.ledgerCheck.answer.note).toContain("Tacos $12.00");
    expect(assistant.ledgerCheck.answer.note).not.toContain("You owe Bob");
  });
});

describe("composed answers stay data-backed and access-safe", () => {
  const balance = {
    kind: "balance" as const, id: "b123", person: { id: 2, name: "Bob" },
    scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
    direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
  };

  it("drops contrary free commentary when structured facts are shown", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Bob commented that the tacos were great. Bob owes you money for lunch.", meta,
      toolCalls: [{ round: 1, name: "get_balances", args: {}, ok: true, rowCount: 1, refs: ["person:2"], ms: 1, error: null }],
      refs: new Map(), subjects: [balance, {
        kind: "record" as const, id: "c5", recordKind: "comment", recordId: 5, title: "Comment on Lunch",
        date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "", amountCents: 0,
        payer: null, shares: [], href: "/groups/7?expense=9&comment=5", receiptHref: null,
        detail: "Bob commented on Lunch on Dec 3: \"the tacos were great\"",
      }],
      composedAnswer: {
        note: "Bob commented that the tacos were great. Bob owes you money for lunch.",
        facts: [
          { subjectId: "b123", text: "You owe Bob $35.00 in Eaters." },
          { subjectId: "c5", text: "Bob commented on Lunch on Dec 3: \"the tacos were great\"" },
        ],
        hiddenCount: 0,
        subjectIds: ["b123", "c5"],
      },
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "group:7", "comment:5"]));
    await POST(request("who owes whom for lunch?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("You owe Bob $35.00 in Eaters.");
    expect(assistant.body).toContain("the tacos were great");
    expect(assistant.body).not.toContain("Bob owes you");
    expect(assistant.ledgerCheck.answer.note).toBe("Bob commented that the tacos were great.");
  });

  const lunch = {
    kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
    date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
    payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
  };
  const comment = {
    kind: "record" as const, id: "c5", recordKind: "comment", recordId: 5, title: "Comment on Lunch",
    date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "", amountCents: 0,
    payer: null, shares: [], href: "/groups/7?expense=9&comment=5", receiptHref: null,
    detail: "Bob commented on Lunch on Dec 3: \"the tacos were great\"",
  };

  it("keeps a selected comment beside its amount with no fake money line", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "unused", meta,
      toolCalls: [{ round: 1, name: "compose_answer", args: {}, ok: true, rowCount: 2, refs: ["expense:9", "comment:5"], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch, comment],
      composedAnswer: {
        note: "",
        facts: [
          { subjectId: "r9", text: "Lunch, $35.00, paid by Bob · Dec 3, Eaters" },
          { subjectId: "c5", text: "Bob commented on Lunch on Dec 3: \"the tacos were great\"" },
        ],
        hiddenCount: 0, subjectIds: ["r9", "c5"],
      },
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "comment:5", "group:7"]));
    await POST(request("what did Bob comment on lunch, and how much was it?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Bob");
    expect(assistant.body).toContain("the tacos were great");
    expect(assistant.body).not.toContain("$0.00");
    expect(assistant.ledgerCheck.answer.note).toBe("");
  });

  it("includes a comment subject in a plain fallback without a money line", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "Bob said the tacos were great.", meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 2, refs: ["expense:9", "comment:5"], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch, comment], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "comment:5", "group:7"]));
    await POST(request("what did Bob comment on lunch?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("Lunch, $35.00, paid by Bob");
    expect(assistant.body).toContain("the tacos were great");
    expect(assistant.body).not.toContain("$0.00");
  });

  it("renders typed ledger facts in one pass without a second LLM loop", async () => {
    mocks.runToolLoop.mockResolvedValueOnce({
      content: "Lunch was $35.00.", meta,
      toolCalls: [{ round: 1, name: "get_record", args: {}, ok: true, rowCount: 1, refs: ["expense:9"], ms: 1, error: null }],
      refs: new Map(), subjects: [lunch], rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["expense:9", "group:7"]));
    await POST(request("how much was lunch?"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
    expect(assistant.body).toBe("Lunch, $35.00, paid by Bob · Dec 3, Eaters");
  });

  it("preserves receipt follow-up text without injecting unrelated balances", async () => {
    mocks.loadRouterWindow.mockResolvedValue([
      { role: "user", body: "Receipt attached", sourceRefs: [], hasReceipt: true },
      { role: "assistant", body: "Dragon City total $149.54. Who paid?", sourceRefs: [] },
    ]);
    mocks.runToolLoop.mockResolvedValueOnce({
      content: "Got it. With Mike counting as 2 people and tax/tip split proportionally, total is $149.54. Who paid?",
      meta,
      toolCalls: [],
      refs: new Map(),
      subjects: [],
      rounds: 1,
      durationMs: 5,
    });
    const response = await POST(request("airplane got wings, me and mike shared the rest"), context);
    expect(response.status).toBe(200);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(mocks.runToolLoop).toHaveBeenCalledTimes(1);
    expect(assistant.body).toContain("$149.54");
    expect(assistant.body).toContain("Who paid?");
    expect(assistant.body).not.toContain("You owe");
  });

  it("withholds a group balance and a record once the group is gone", async () => {
    mocks.runToolLoop.mockResolvedValue({
      content: "", meta,
      toolCalls: [{ round: 1, name: "explain_ledger", args: {}, ok: true, rowCount: 2, refs: ["group:7", "expense:9"], ms: 1, error: null }],
      refs: new Map(), subjects: [balance, {
        kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
        date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
        payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
      }],
      composedAnswer: {
        note: "",
        facts: [
          { subjectId: "b123", text: "You owe Bob $35.00 in Eaters." },
          { subjectId: "r9", text: "Lunch, $35.00, paid by Bob · Dec 3, Eaters" },
        ],
        hiddenCount: 0,
        subjectIds: ["b123", "r9"],
      },
      rounds: 1, durationMs: 5,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2"]));
    await POST(request("explain lunch"), context);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.body).not.toContain("Eaters");
    expect(assistant.body).not.toContain("$35.00");
    expect(assistant.ledgerCheck.subjects).toEqual([]);
    expect(assistant.ledgerCheck.hiddenCount).toBeGreaterThan(0);
  });

  it("batches multiple person source refs into one accessibleRefs call instead of an N+1 loop", async () => {
    mocks.loadRouterWindow.mockResolvedValue([
      { role: "assistant", body: "Turn 1", sourceRefs: [{ ref: "person:2", groupId: null }] },
      { role: "assistant", body: "Turn 2", sourceRefs: [{ ref: "person:3", groupId: null }] },
      { role: "assistant", body: "Turn 3", sourceRefs: [{ ref: "person:4", groupId: null }] },
    ]);
    mocks.runToolLoop.mockResolvedValue({
      content: "Got it.",
      meta,
      toolCalls: [],
      refs: new Map(),
      subjects: [],
      rounds: 1,
      durationMs: 3,
    });
    mocks.accessibleRefs.mockResolvedValue(new Set(["person:2", "person:4"]));
    const response = await POST(request("thanks"), context);
    expect(response.status).toBe(200);
    expect(mocks.accessibleRefs).toHaveBeenCalledTimes(1);
    const checkedRefs = (mocks.accessibleRefs.mock.calls[0][0] as { ref: string }[]).map((r) => r.ref).sort();
    expect(checkedRefs).toEqual(["person:2", "person:3", "person:4"]);
    const assistant = mocks.finalizeAssistantReply.mock.calls.at(-1)![0];
    expect(assistant.sourceRefs).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "person:2", groupId: null },
      { ref: "person:4", groupId: null },
    ]));
    expect(assistant.sourceRefs).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "person:3" }),
    ]));
  });
});
