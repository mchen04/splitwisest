import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][][] = [];
  const direct = {
    updateRows: [] as unknown[],
    expenseRows: [] as unknown[],
    calls: [] as string[],
  };
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: unknown) => {
    const entries = typeof run === "function" ? run(tx) : run;
    return results.shift() ?? (entries as unknown[]).map(() => []);
  });
  const sql = Object.assign(vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    direct.calls.push(text);
    if (text.includes("UPDATE ai_chat_drafts") && text.includes("SET draft_json")) return direct.updateRows;
    if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return direct.expenseRows;
    return [];
  }), { transaction });
  const store = {
    get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
    set: vi.fn((key: string, value: string) => jar.set(key, value)),
    delete: vi.fn(),
  };
  return { jar, results, direct, transaction, sql, store };
});

vi.mock("@/lib/db", () => ({ sql: state.sql }));
vi.mock("next/headers", () => ({ cookies: async () => state.store }));
vi.mock("next/server", async (original) => ({ ...await original(), after: vi.fn() }));

const cancelRoute = await import("@/app/api/groups/[id]/ai-chat/draft/cancel/route");
const draftRoute = await import("@/app/api/groups/[id]/ai-chat/draft/route");
const confirmRoute = await import("@/app/api/groups/[id]/ai-chat/draft/confirm/route");
const sourcesRoute = await import("@/app/api/groups/[id]/ai-chat/messages/[messageId]/sources/route");
const pushRoute = await import("@/app/api/push/test/route");

const token = "a".repeat(64);
const user = { id: "1", username: "mia", display_name: "Mia", invite_code: "invite" };
const group = { id: "7", name: "Eaters", currency: "USD", ai_expense_chat_enabled: true, is_member: true, is_active: true };
const context = { params: Promise.resolve({ id: "7", messageId: "10" }) };

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function patch(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function queue(...entries: unknown[][]) {
  state.results.push(entries);
}

const draftJson = {
  title: "Lunch",
  amountCents: 1000,
  currency: "USD",
  date: "2026-12-01",
  payerId: 1,
  categoryId: null,
  notes: "",
  splitMethod: "equal",
  participants: [{ userId: 1 }],
};

const draftRow = {
  id: "9",
  group_id: "7",
  state: "draft",
  draft_json: draftJson,
  proposal: draftJson,
  source_refs: [{ ref: "group:7", groupId: 7 }],
  attempt_token: null,
  receipt_message_id: null,
  confirm_request_id: null,
  confirmed_expense_id: null,
  created_at: "2026-12-06T00:00:00Z",
  updated_at: "2026-12-06T00:00:00Z",
  revision: "rev-1",
};

const members = [{ id: "1", display_name: "Mia", username: "mia" }];
const categories = [{ id: "3", name: "Food", icon: "utensils" }];

beforeEach(() => {
  vi.clearAllMocks();
  state.jar.clear();
  state.jar.set("sw_session", token);
  state.results.length = 0;
  state.direct.updateRows = [];
  state.direct.expenseRows = [];
  state.direct.calls = [];
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_SUBJECT;
  delete process.env.PUSH_ALLOWED_USER_IDS;
});

describe("folded AI chat draft cancel", () => {
  it("cancels in one transaction", async () => {
    queue([user], [group], [{ id: "4" }], [], [{ prior_state: "draft", cancelled: true }]);
    const response = await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 9 }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, cancelled: true });
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 409 for an already confirmed draft", async () => {
    queue([user], [group], [{ id: "4" }], [], [{ prior_state: "confirmed", cancelled: false }]);
    const response = await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 9 }), context);
    expect(response.status).toBe(409);
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 404 for a missing conversation and 403 for a non-member", async () => {
    queue([user], [group], [], [], [{ prior_state: null, cancelled: false }]);
    expect((await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 9 }), context)).status).toBe(404);
    state.results.length = 0;
    queue([user], [{ ...group, is_member: false }], [{ id: "4" }], [], [{ prior_state: "draft", cancelled: true }]);
    expect((await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 9 }), context)).status).toBe(403);
  });

  it("keeps 401 and 400", async () => {
    state.jar.clear();
    expect((await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 9 }), context)).status).toBe(401);
    expect(state.transaction).not.toHaveBeenCalled();
    state.jar.set("sw_session", token);
    queue([user], [group], [{ id: "4" }], [], [{ prior_state: "draft", cancelled: true }]);
    expect((await cancelRoute.POST(post("/api/groups/7/ai-chat/draft/cancel", { draftId: 0 }), context)).status).toBe(400);
  });
});

describe("folded AI chat draft edit", () => {
  it("loads the target in one transaction and updates in one query", async () => {
    queue([user], [group], [{ id: "4" }], [draftRow], members, categories);
    state.direct.updateRows = [{ ...draftRow }];
    const response = await draftRoute.PATCH(
      patch("/api/groups/7/ai-chat/draft", { draftId: 9, draft: draftJson, expectedRevision: "rev-1" }),
      context,
    );
    expect(response.status).toBe(200);
    expect(state.transaction).toHaveBeenCalledOnce();
    expect(state.direct.calls.filter((text) => text.includes("UPDATE ai_chat_drafts") && text.includes("SET draft_json"))).toHaveLength(1);
  });

  it("keeps 409 for a non-editable draft", async () => {
    queue([user], [group], [{ id: "4" }], [{ ...draftRow, state: "confirmed" }], members, categories);
    const response = await draftRoute.PATCH(
      patch("/api/groups/7/ai-chat/draft", { draftId: 9, draft: draftJson }),
      context,
    );
    expect(response.status).toBe(409);
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an invalid body", async () => {
    queue([user], [group], [{ id: "4" }], [draftRow], members, categories);
    const response = await draftRoute.PATCH(patch("/api/groups/7/ai-chat/draft", { draftId: 0 }), context);
    expect(response.status).toBe(400);
  });
});

describe("folded AI chat draft confirm", () => {
  it("loads the target in one transaction and confirms in one transaction", async () => {
    queue([user], [group], [{ id: "4" }], [draftRow], members, categories);
    queue([], [{
      prior_state: "draft", revision_matches: true, existing_request_id: null,
      new_expense_id: "99", existing_expense_id: null, receipt_message_id: null,
    }]);
    const response = await confirmRoute.POST(post("/api/groups/7/ai-chat/draft/confirm", {
      draftId: 9,
      confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
      revision: "rev-1",
    }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, expenseId: 99, idempotent: false, receipt: null });
    expect(state.transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 409 for a stale revision before confirming", async () => {
    queue([user], [group], [{ id: "4" }], [draftRow], members, categories);
    const response = await confirmRoute.POST(post("/api/groups/7/ai-chat/draft/confirm", {
      draftId: 9,
      confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
      revision: "rev-old",
    }), context);
    expect(response.status).toBe(409);
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 409 for a cancelled draft", async () => {
    queue([user], [group], [{ id: "4" }], [{ ...draftRow, state: "cancelled" }], members, categories);
    const response = await confirmRoute.POST(post("/api/groups/7/ai-chat/draft/confirm", {
      draftId: 9,
      confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
      revision: "rev-1",
    }), context);
    expect(response.status).toBe(409);
  });
});

describe("folded message sources", () => {
  it("loads auth, group, conversation and message in one transaction", async () => {
    queue([user], [group], [{ id: "4" }], [{
      id: "10", role: "assistant", source_refs: [{ ref: "group:7", groupId: 7 }],
      evidence_refs: [], ledger_check: null, evidence_links: [],
    }]);
    const response = await sourcesRoute.GET(
      new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources"), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ total: 0, contributorTotal: 0, contextTotal: 0, items: [], next: null });
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 404 for a withheld message", async () => {
    queue([user], [group], [{ id: "4" }], []);
    const response = await sourcesRoute.GET(
      new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources"), context);
    expect(response.status).toBe(404);
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("runs detail lookups in one transaction", async () => {
    queue([user], [group], [{ id: "4" }], [{
      id: "10", role: "assistant", source_refs: [{ ref: "group:7", groupId: 7 }],
      evidence_refs: [{ ref: "expense:5", groupId: 7 }], ledger_check: null, evidence_links: [],
    }]);
    state.direct.expenseRows = [{ id: "5", group_id: "7" }];
    queue([{ id: "5", title: "Lunch", date: "2026-12-01", amount_cents: 1000, currency: "USD" }]);
    const response = await sourcesRoute.GET(
      new NextRequest("http://localhost/api/groups/7/ai-chat/messages/10/sources"), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, items: [{ ref: "expense:5", label: "Lunch" }] });
    expect(state.transaction).toHaveBeenCalledTimes(2);
  });
});

describe("folded push test delivery", () => {
  const pushBody = { subscriptionId: 4, delaySeconds: 0 };

  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = "public";
    process.env.VAPID_PRIVATE_KEY = "private";
    process.env.VAPID_SUBJECT = "mailto:test@example.com";
    process.env.PUSH_ALLOWED_USER_IDS = "all";
  });

  it("queues a test notification in one transaction", async () => {
    queue([user], [{ attempts: "1", notification_id: "7" }]);
    const response = await pushRoute.POST(post("/api/push/test", pushBody));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 7, queued: true, delaySeconds: 0 });
    expect(state.transaction).toHaveBeenCalledOnce();
  });

  it("keeps 409 for an unknown device and 429 for the rate limit", async () => {
    queue([user], [{ attempts: "1", notification_id: null }]);
    expect((await pushRoute.POST(post("/api/push/test", pushBody))).status).toBe(409);
    state.results.length = 0;
    queue([user], [{ attempts: "4", notification_id: null }]);
    expect((await pushRoute.POST(post("/api/push/test", pushBody))).status).toBe(429);
    expect(state.transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 503, 400 and 401", async () => {
    delete process.env.VAPID_PUBLIC_KEY;
    queue([user], [{ attempts: null, notification_id: null }]);
    expect((await pushRoute.POST(post("/api/push/test", pushBody))).status).toBe(503);
    process.env.VAPID_PUBLIC_KEY = "public";
    state.results.length = 0;
    queue([user], [{ attempts: "1", notification_id: null }]);
    expect((await pushRoute.POST(post("/api/push/test", { subscriptionId: 0 }))).status).toBe(400);
    state.jar.clear();
    state.results.length = 0;
    expect((await pushRoute.POST(post("/api/push/test", pushBody))).status).toBe(401);
  });
});
