import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  requireAiChatGroup: vi.fn(),
  loadConversation: vi.fn(),
  loadMessageSources: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ sql: vi.fn() }));
vi.mock("@/lib/auth", async (original) => {
  const real = await original<typeof import("@/lib/auth")>();
  return { ...real, requireUser: mocks.requireUser };
});
vi.mock("@/lib/groups", async (original) => {
  const real = await original<typeof import("@/lib/groups")>();
  return { ...real, parseGroupId: () => 7 };
});
vi.mock("@/lib/ai-expense-chat", async (original) => {
  const real = await original<typeof import("@/lib/ai-expense-chat")>();
  return {
    ...real,
    requireAiChatGroup: mocks.requireAiChatGroup,
    loadConversation: mocks.loadConversation,
    loadMessageSources: mocks.loadMessageSources,
  };
});

const { GET } = await import("@/app/api/groups/[id]/ai-chat/messages/[messageId]/sources/route");

const context = { params: Promise.resolve({ id: "7", messageId: "10" }) };

function request() {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources?after=expense:50");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireUser.mockResolvedValue({ id: 1, displayName: "Mia" });
  mocks.requireAiChatGroup.mockResolvedValue({ id: 7, name: "Eaters", currency: "USD" });
  mocks.loadConversation.mockResolvedValue({ id: 4, updatedAt: null });
  mocks.loadMessageSources.mockResolvedValue({ total: 55, contributorTotal: 55, contextTotal: 0, items: [], next: null });
});

describe("message sources route", () => {
  it("passes the stored-order cursor and returns the paged payload", async () => {
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ total: 55, contributorTotal: 55, contextTotal: 0, items: [], next: null });
    expect(mocks.loadMessageSources).toHaveBeenCalledWith({
      conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: "expense:50", timeZone: "UTC",
    });
  });

  it("passes the viewer time zone from the client", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources?timeZone=America%2FLos_Angeles"),
      context
    );
    expect(response.status).toBe(200);
    expect(mocks.loadMessageSources).toHaveBeenCalledWith(expect.objectContaining({
      timeZone: "America/Los_Angeles",
    }));
  });

  it("returns 404 when the message is withheld", async () => {
    const { DomainError } = await import("@/lib/errors");
    mocks.loadMessageSources.mockRejectedValueOnce(new DomainError("Message not found", 404));
    const response = await GET(request(), context);
    expect(response.status).toBe(404);
  });

  it("rejects a non-positive message id", async () => {
    const response = await GET(request(), { params: Promise.resolve({ id: "7", messageId: "0" }) });
    expect(response.status).toBe(404);
    expect(mocks.loadMessageSources).not.toHaveBeenCalled();
  });
});
