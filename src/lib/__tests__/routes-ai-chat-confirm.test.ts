import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSessionToken: vi.fn(),
  loadAiChatDraftTargetForToken: vi.fn(),
  draftIsAccessible: vi.fn(),
  confirmDraft: vi.fn(),
  parseDraftInput: vi.fn(),
  sourceRefsAccessible: vi.fn(),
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
vi.mock("@/lib/ai-answer-links", async (original) => {
  const real = await original<typeof import("@/lib/ai-answer-links")>();
  return { ...real, sourceRefsAccessible: mocks.sourceRefsAccessible };
});
vi.mock("@/lib/ai-expense-chat", async (original) => {
  const real = await original<typeof import("@/lib/ai-expense-chat")>();
  return {
    ...real,
    loadAiChatDraftTargetForToken: mocks.loadAiChatDraftTargetForToken,
    draftIsAccessible: mocks.draftIsAccessible,
    confirmDraft: mocks.confirmDraft,
    parseDraftInput: mocks.parseDraftInput,
  };
});

const { POST } = await import("@/app/api/groups/[id]/ai-chat/draft/confirm/route");

const body = {
  draftId: 9,
  confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
  revision: "rev-1",
};

function request(payload: Record<string, unknown> = body) {
  return new NextRequest("http://localhost/api/groups/7/ai-chat/draft/confirm", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json" },
  });
}

const context = { params: Promise.resolve({ id: "7" }) };
const confirmedDraft = {
  id: 9,
  group_id: 7,
  state: "confirmed",
  draft_json: {},
  revision: "rev-1",
  confirm_request_id: body.confirmRequestId,
  confirmed_expense_id: 55,
  source_refs: [{ ref: "expense:41", groupId: 7 }],
  created_at: "2026-12-06T00:00:00Z",
  updated_at: "2026-12-06T00:00:00Z",
};
const target = {
  user: { id: 1, username: "mia", displayName: "Mia", inviteCode: "invite" },
  group: { id: 7, name: "Eaters", currency: "USD" },
  conversation: { id: 4, updatedAt: null },
  existing: confirmedDraft,
  context: {
    groupId: 7,
    groupName: "Eaters",
    currency: "USD",
    members: [{ id: 1, displayName: "Mia", username: "mia" }],
    categories: [],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSessionToken.mockResolvedValue("a".repeat(64));
  mocks.loadAiChatDraftTargetForToken.mockResolvedValue(target);
  mocks.draftIsAccessible.mockResolvedValue(false);
  mocks.sourceRefsAccessible.mockResolvedValue(true);
});

describe("confirm retry after source access loss", () => {
  it("returns the already recorded result without disclosing the hidden source record", async () => {
    mocks.sourceRefsAccessible.mockResolvedValue(false);
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      recorded: true,
      expenseId: null,
      idempotent: true,
      receipt: null,
    });
    expect(mocks.draftIsAccessible).not.toHaveBeenCalled();
    expect(mocks.confirmDraft).not.toHaveBeenCalled();
  });

  it("still returns the expense id while that expense is readable", async () => {
    mocks.sourceRefsAccessible.mockResolvedValue(true);
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      recorded: true,
      expenseId: 55,
      idempotent: true,
      receipt: null,
    });
    expect(mocks.confirmDraft).not.toHaveBeenCalled();
  });

  it("reports the private-chat receipt location for a draft from an attachment turn", async () => {
    mocks.loadAiChatDraftTargetForToken.mockResolvedValueOnce({
      ...target,
      existing: { ...confirmedDraft, receipt_message_id: 41 },
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      expenseId: 55,
      receipt: { location: "private_chat", messageId: 41 },
    });
  });

  it("keeps 401 for a missing session", async () => {
    const { AuthError } = await import("@/lib/auth");
    mocks.requireSessionToken.mockRejectedValueOnce(new AuthError());
    const response = await POST(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.loadAiChatDraftTargetForToken).not.toHaveBeenCalled();
  });
});
