import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  requireAiChatGroup: vi.fn(),
  ensureConversation: vi.fn(),
  appendMessage: vi.fn(),
  insertChatAttachment: vi.fn(),
  loadAiChatContext: vi.fn(),
  loadRouterWindow: vi.fn(),
  loadActiveDraft: vi.fn(),
  loadConversationMessages: vi.fn(),
  saveActiveDraft: vi.fn(),
  cancelActiveDraft: vi.fn(),
  parseDraftInput: vi.fn(),
  callRouter: vi.fn(),
  compactionConfig: vi.fn(),
  maybeCompactConversation: vi.fn(),
  computeCanonicalDebtExplanation: vi.fn(),
  formatCanonicalDebtExplanation: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ sql: vi.fn() }));
vi.mock("@/lib/auth", async (original) => {
  const real = await original<typeof import("@/lib/auth")>();
  return { ...real, requireUser: mocks.requireUser };
});
vi.mock("@/lib/ai-router", () => ({
  callRouter: mocks.callRouter,
  RouterError: class RouterError extends Error {},
}));
vi.mock("@/lib/ai-expense-chat", () => ({
  appendMessage: mocks.appendMessage,
  cancelActiveDraft: mocks.cancelActiveDraft,
  ensureConversation: mocks.ensureConversation,
  insertChatAttachment: mocks.insertChatAttachment,
  loadActiveDraft: mocks.loadActiveDraft,
  loadAiChatContext: mocks.loadAiChatContext,
  loadConversationMessages: mocks.loadConversationMessages,
  loadRouterWindow: mocks.loadRouterWindow,
  parseDraftInput: mocks.parseDraftInput,
  requireAiChatGroup: mocks.requireAiChatGroup,
  saveActiveDraft: mocks.saveActiveDraft,
}));
vi.mock("@/lib/ai-chat-compaction", () => ({
  compactionConfig: mocks.compactionConfig,
  maybeCompactConversation: mocks.maybeCompactConversation,
}));
vi.mock("@/lib/ai-debt-explanation", async (original) => {
  const real = await original<typeof import("@/lib/ai-debt-explanation")>();
  return {
    ...real,
    computeCanonicalDebtExplanation: mocks.computeCanonicalDebtExplanation,
    formatCanonicalDebtExplanation: mocks.formatCanonicalDebtExplanation,
  };
});

const { POST } = await import("@/app/api/groups/[id]/ai-chat/messages/route");

const group = { id: 7, name: "Eaters", currency: "USD" };
const members = [
  { id: 1, displayName: "Ada", username: "ada" },
  { id: 2, displayName: "Ben", username: "ben" },
];
const balancesLink = { kind: "balances", label: "Group balances", href: "/groups/7?tab=balances", recordId: null };
const meta = { provider: "anthropic", model: "claude", fallback: null, status: 200 };

function request(body: string) {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages", {
    method: "POST",
    body: JSON.stringify({ body }),
    headers: { "content-type": "application/json" },
  });
}

const context = { params: Promise.resolve({ id: "7" }) };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("MROUTER_PASSWORD", "test-password");
  mocks.requireUser.mockResolvedValue({ id: 1, displayName: "Ada" });
  mocks.requireAiChatGroup.mockResolvedValue(group);
  mocks.ensureConversation.mockResolvedValue(4);
  mocks.appendMessage.mockResolvedValue(10);
  mocks.loadAiChatContext.mockResolvedValue({
    groupId: 7, groupName: "Eaters", currency: "USD", members, categories: [],
  });
  mocks.loadRouterWindow.mockResolvedValue([]);
  mocks.compactionConfig.mockReturnValue({ triggerChars: 4000, minMessages: 8, recentWindow: 4 });
  mocks.maybeCompactConversation.mockResolvedValue({ latest: null, compactedThisTurn: false, overheadMs: 0 });
  mocks.loadActiveDraft.mockResolvedValue(null);
  mocks.loadConversationMessages.mockResolvedValue({ messages: [], hasMore: false });
  mocks.formatCanonicalDebtExplanation.mockReturnValue("You owe Ben $12.34 in Eaters.");
  mocks.computeCanonicalDebtExplanation.mockResolvedValue({ links: [balancesLink] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AI chat message routing", () => {
  it("answers a debt question deterministically without calling the router", async () => {
    const response = await POST(request("Why do I owe Ben?"), context);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(mocks.callRouter).not.toHaveBeenCalled();
    expect(mocks.computeCanonicalDebtExplanation).toHaveBeenCalledWith({
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      viewerId: 1,
      counterpartyId: 2,
    });
    expect(json.route).toBeNull();
    expect(json.compaction).toMatchObject({ promptChars: 0, historyMessagesSent: 0 });
    const assistant = mocks.appendMessage.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({ role: "assistant", body: "You owe Ben $12.34 in Eaters." });
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("keeps mixed-word expense reports on the router draft path", async () => {
    mocks.callRouter.mockResolvedValue({
      content: JSON.stringify({
        reply: "Ready to record dinner.",
        action: "propose_draft",
        draft: {
          title: "Dinner",
          amountCents: 3000,
          currency: "USD",
          date: "2026-12-04",
          payerId: 1,
          categoryId: null,
          notes: "",
          splitMethod: "equal",
          participants: [{ userId: 1 }, { userId: 2 }],
        },
      }),
      meta,
    });
    mocks.parseDraftInput.mockReturnValue({ title: "Dinner", amountCents: 3000 });
    const response = await POST(request("I paid $30 for dinner, Ben owes me $15"), context);
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(mocks.computeCanonicalDebtExplanation).not.toHaveBeenCalled();
    expect(mocks.callRouter).toHaveBeenCalledTimes(1);
    expect(mocks.saveActiveDraft).toHaveBeenCalledTimes(1);
    expect(json.route).toEqual(meta);
    const assistant = mocks.appendMessage.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({ role: "assistant", body: "Ready to record dinner." });
  });

  it("asks for scope instead of guessing when a merchant follows 'from'", async () => {
    const response = await POST(request("Why do I owe Ben from Taco Bell?"), context);
    expect(response.status).toBe(200);
    expect(mocks.callRouter).not.toHaveBeenCalled();
    expect(mocks.computeCanonicalDebtExplanation).not.toHaveBeenCalled();
    const assistant = mocks.appendMessage.mock.calls.at(-1)![0];
    expect(assistant.body).toContain("AI chat only reads Eaters.");
    expect(assistant.body).toContain(`"Taco Bell"`);
    expect(assistant.body).toContain("I can't check balances outside Eaters.");
  });

  it("keeps an 'and I paid' follow-up on the router clarification path", async () => {
    mocks.loadRouterWindow.mockResolvedValue([{ role: "user", body: "Why do I owe Ben?" }]);
    mocks.callRouter.mockResolvedValue({
      content: JSON.stringify({
        reply: "I need one detail first.",
        action: "clarify",
        questions: ["Which day was that?"],
      }),
      meta,
    });
    const response = await POST(request("and I paid $20 for lunch with Ben"), context);
    expect(response.status).toBe(200);
    expect(mocks.computeCanonicalDebtExplanation).not.toHaveBeenCalled();
    expect(mocks.callRouter).toHaveBeenCalledTimes(1);
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
    const assistant = mocks.appendMessage.mock.calls.at(-1)![0];
    expect(assistant).toMatchObject({ role: "assistant" });
    expect(assistant.body).toContain("I need one detail first.");
    expect(assistant.body).toContain("Which day was that?");
  });
});
