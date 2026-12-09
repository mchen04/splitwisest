import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSessionToken: vi.fn(),
  loadMessageSourcesForToken: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ sql: vi.fn() }));
vi.mock("@/lib/auth", async (original) => {
  const real = await original<typeof import("@/lib/auth")>();
  return { ...real, requireSessionToken: mocks.requireSessionToken };
});
vi.mock("@/lib/groups", async (original) => {
  const real = await original<typeof import("@/lib/groups")>();
  return { ...real, parseGroupId: () => 7 };
});
vi.mock("@/lib/ai-expense-chat", async (original) => {
  const real = await original<typeof import("@/lib/ai-expense-chat")>();
  return {
    ...real,
    loadMessageSourcesForToken: mocks.loadMessageSourcesForToken,
  };
});

const { GET } = await import("@/app/api/groups/[id]/ai-chat/messages/[messageId]/sources/route");

const context = { params: Promise.resolve({ id: "7", messageId: "10" }) };

function request() {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources?after=expense:50");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSessionToken.mockResolvedValue("a".repeat(64));
  mocks.loadMessageSourcesForToken.mockImplementation(async (args: { messageId: number }) => {
    if (args.messageId <= 0) {
      const { DomainError } = await import("@/lib/errors");
      throw new DomainError("Message not found", 404);
    }
    return {
      userId: 1,
      group: { id: 7, name: "Eaters", currency: "USD" },
      sources: { total: 55, contributorTotal: 55, contextTotal: 0, items: [], next: null },
    };
  });
});

describe("message sources route", () => {
  it("passes the stored-order cursor and returns the paged payload", async () => {
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ total: 55, contributorTotal: 55, contextTotal: 0, items: [], next: null });
    expect(mocks.loadMessageSourcesForToken).toHaveBeenCalledWith({
      token: "a".repeat(64), groupId: 7, messageId: 10, after: "expense:50", timeZone: "UTC",
    });
  });

  it("passes the viewer time zone from the client", async () => {
    const response = await GET(
      new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources?timeZone=America%2FLos_Angeles"),
      context
    );
    expect(response.status).toBe(200);
    expect(mocks.loadMessageSourcesForToken).toHaveBeenCalledWith(expect.objectContaining({
      timeZone: "America/Los_Angeles",
    }));
  });

  it("returns 404 when the message is withheld", async () => {
    const { DomainError } = await import("@/lib/errors");
    mocks.loadMessageSourcesForToken.mockRejectedValueOnce(new DomainError("Message not found", 404));
    const response = await GET(request(), context);
    expect(response.status).toBe(404);
  });

  it("rejects a non-positive message id", async () => {
    const response = await GET(request(), { params: Promise.resolve({ id: "7", messageId: "0" }) });
    expect(response.status).toBe(404);
  });

  it("keeps 401 for a missing session", async () => {
    const { AuthError } = await import("@/lib/auth");
    mocks.requireSessionToken.mockRejectedValueOnce(new AuthError());
    const response = await GET(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.loadMessageSourcesForToken).not.toHaveBeenCalled();
  });
});
