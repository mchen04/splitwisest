import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar, results } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: ((writer: typeof tx) => unknown) | unknown[]) => {
    if (typeof run === "function") run(tx);
    return results.shift() ?? [];
  });
  const sql = Object.assign(vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    text: strings.join("?"), values,
  })), { transaction });
  return { sql, transaction, jar, results };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string) => jar.set(key, value),
}) }));

const groupMessages = await import("@/app/api/groups/[id]/messages/route");
const directMessages = await import("@/app/api/dm/[friendId]/messages/route");
const groupExpenses = await import("@/app/api/groups/[id]/expenses/route");
const expenseAttachments = await import("@/app/api/expenses/[id]/attachments/route");
const notifications = await import("@/app/api/notifications/route");
const notificationSettings = await import("@/app/api/notification-settings/route");
const groupJoin = await import("@/app/api/groups/join/route");
const expenseDetail = await import("@/app/api/expenses/[id]/route");
const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const group = { ...viewer, group_id: "1", is_member: true };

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

function remove(path: string) {
  return new NextRequest(`http://localhost${path}`, { method: "DELETE" });
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function upload(path: string, bytes = PNG, type = "image/png") {
  const form = new FormData();
  form.set("file", new File([new Uint8Array(bytes)], "receipt.png", { type }));
  return new NextRequest(`http://localhost${path}`, { method: "POST", body: form });
}

const expenseRow = {
  id: "5",
  group_id: "1",
  title: "Lunch",
  amount_cents: "1000",
  currency: "USD",
  unit_id: null,
  unit_name: null,
  is_member: true,
  updated_at: "2026-10-01T00:00:00.000000Z",
};

describe("single-request message writes", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("returns the durable group message from one transaction", async () => {
    results.push([[group], [{ id: "9", sender_id: "7", created_at: "2026-10-01T00:00:00Z" }]]);
    const response = await groupMessages.POST(post("/api/groups/1/messages", { body: "Hello" }),
      { params: Promise.resolve({ id: "1" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 9,
      message: { id: 9, senderId: 7, senderName: "Alice", body: "Hello", createdAt: "2026-10-01T00:00:00Z" },
    });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps the 403 for a non-member", async () => {
    results.push([[{ ...group, is_member: false }], []]);
    const response = await groupMessages.POST(post("/api/groups/1/messages", { body: "Hello" }),
      { params: Promise.resolve({ id: "1" }) });
    expect(response.status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("returns the durable direct message from one transaction", async () => {
    results.push([[viewer], [{ id: "11", sender_id: "7", created_at: "2026-10-01T00:00:00Z" }]]);
    const response = await directMessages.POST(post("/api/dm/2/messages", { body: "Hi" }),
      { params: Promise.resolve({ friendId: "2" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 11,
      message: { id: 11, senderId: 7, senderName: "Alice", body: "Hi", createdAt: "2026-10-01T00:00:00Z" },
    });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("rejects a malformed session before any database request", async () => {
    jar.set("sw_session", "bogus");
    const response = await groupMessages.POST(post("/api/groups/1/messages", { body: "Hello" }),
      { params: Promise.resolve({ id: "1" }) });
    expect(response.status).toBe(401);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("durably confirmed expense creation", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("returns the saved list row after membership and insert round trips", async () => {
    results.push([
      [viewer],
      [{ id: "1", currency: "USD", category_name: null, is_member: true }],
      [{ user_id: "7", display_name: "Alice", category_allowed: true }],
      [],
    ]);
    results.push([[], [{ id: "21", updated_at_token: "2026-10-01T00:00:00.000000Z" }]]);
    const response = await groupExpenses.POST(post("/api/groups/1/expenses", {
      title: "Lunch",
      amountCents: 1000,
      currency: "USD",
      date: "2026-10-01",
      payerId: 7,
      notes: "",
      splitMethod: "equal",
      participants: [{ userId: 7 }],
    }), { params: Promise.resolve({ id: "1" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 21,
      expense: {
        id: 21,
        title: "Lunch",
        amountCents: 1000,
        currency: "USD",
        convertedCents: 1000,
        date: "2026-10-01",
        payerId: 7,
        payerName: "Alice",
        categoryName: null,
        unitId: null,
        unitName: null,
        updatedAt: "2026-10-01T00:00:00.000000Z",
        attachmentCount: 0,
        shares: [{ userId: 7, shareCents: 1000, convertedShareCents: 1000 }],
      },
    });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 403 for a non-member before returning an expense", async () => {
    results.push([
      [viewer],
      [{ id: "1", currency: "USD", category_name: null, is_member: false }],
      [{ user_id: "7", display_name: "Alice", category_allowed: true }],
      [],
    ]);
    const response = await groupExpenses.POST(post("/api/groups/1/expenses", {
      title: "Lunch",
      amountCents: 1000,
      currency: "USD",
      date: "2026-10-01",
      payerId: 7,
      notes: "",
      splitMethod: "equal",
      participants: [{ userId: 7 }],
    }), { params: Promise.resolve({ id: "1" }) });
    expect(response.status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });
});

describe("folded expense attachment upload", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("returns the stored attachment from one transaction", async () => {
    results.push([[{ ...viewer, expense_id: "5", group_id: "1", is_member: true }], [], [{ id: "31" }]]);
    const response = await expenseAttachments.POST(upload("/api/expenses/5/attachments"),
      { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 31 });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 401 for an expired session", async () => {
    results.push([[]]);
    const response = await expenseAttachments.POST(upload("/api/expenses/5/attachments"),
      { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 404 for a missing expense", async () => {
    results.push([[{ ...viewer, expense_id: null, group_id: null, is_member: false }], [], []]);
    const response = await expenseAttachments.POST(upload("/api/expenses/5/attachments"),
      { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 403 for a non-member", async () => {
    results.push([[{ ...viewer, expense_id: "5", group_id: "1", is_member: false }], [], []]);
    const response = await expenseAttachments.POST(upload("/api/expenses/5/attachments"),
      { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("rejects an invalid file before any database request", async () => {
    const response = await expenseAttachments.POST(
      upload("/api/expenses/5/attachments", [0x00, 0x01], "image/png"),
      { params: Promise.resolve({ id: "5" }) },
    );
    expect(response.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe("folded notification mark-read", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("marks notifications read in one transaction", async () => {
    results.push([[viewer], []]);
    const response = await notifications.PATCH(patch("/api/notifications", { id: 3, read: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 401 for an expired session", async () => {
    results.push([[]]);
    const response = await notifications.PATCH(patch("/api/notifications", { id: 3, read: true }));
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an invalid body after session auth", async () => {
    results.push([[viewer], []]);
    const response = await notifications.PATCH(patch("/api/notifications", { id: 3, throughId: 9, read: true }));
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });
});

describe("folded notification settings", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("reads settings and devices in one transaction", async () => {
    results.push([[viewer], [{ push_enabled: false, categories: { expenses: false } }],
      [{ id: "4", label: "Phone", updated_at: "2026-10-01T00:00:00Z" }]]);
    const response = await notificationSettings.GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      preferences: { pushEnabled: false, categories: { expenses: false, settlements: true } },
      devices: [{ id: 4, label: "Phone", updatedAt: "2026-10-01T00:00:00Z" }],
      publicKey: null,
    });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 401 when the session is expired", async () => {
    results.push([[], [], []]);
    const response = await notificationSettings.GET();
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("updates settings in one transaction", async () => {
    results.push([[viewer], [], [{ push_enabled: false, categories: { expenses: false } }],
      [{ id: "4", label: "Phone", updated_at: "2026-10-01T00:00:00Z" }]]);
    const response = await notificationSettings.PATCH(
      patch("/api/notification-settings", { pushEnabled: false, categories: { expenses: false } }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      preferences: { pushEnabled: false, categories: { expenses: false } },
      devices: [{ id: 4, label: "Phone", updatedAt: "2026-10-01T00:00:00Z" }],
    });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 401 and skips the upsert for an expired session", async () => {
    results.push([[], [], [], []]);
    const response = await notificationSettings.PATCH(
      patch("/api/notification-settings", { pushEnabled: false }),
    );
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an invalid body after session auth", async () => {
    results.push([[viewer], [], [], []]);
    const response = await notificationSettings.PATCH(
      patch("/api/notification-settings", { pushEnabled: "yes" }),
    );
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });
});

describe("folded group join", () => {
  const limits = [[{ attempts: "1" }], [{ attempts: "1" }]];

  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("joins after one combined lookup and one join transaction", async () => {
    results.push(limits);
    results.push([[viewer], [{ id: "1", name: "Group", is_member: false }], []]);
    results.push([[], [], [], [{ group_exists: true, joined: true }]]);
    const response = await groupJoin.POST(post("/api/groups/join", { code: "invite" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 1 });
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it("keeps alreadyMember without running the join transaction", async () => {
    results.push(limits);
    results.push([[viewer], [{ id: "1", name: "Group", is_member: true }], []]);
    const response = await groupJoin.POST(post("/api/groups/join", { code: "invite" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 1, alreadyMember: true });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 400 for an unknown invite code", async () => {
    results.push(limits);
    results.push([[viewer], [], []]);
    const response = await groupJoin.POST(post("/api/groups/join", { code: "missing" }));
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 400 when the invite limiter is exhausted", async () => {
    results.push([[{ attempts: "121" }], [{ attempts: "1" }]]);
    const response = await groupJoin.POST(post("/api/groups/join", { code: "invite" }));
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 401 for an expired session", async () => {
    results.push(limits);
    results.push([[], [], []]);
    const response = await groupJoin.POST(post("/api/groups/join", { code: "invite" }));
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});

describe("folded expense delete", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  const url = "/api/expenses/5?expectedUpdatedAt=2026-10-01T00%3A00%3A00.000000Z";

  it("loads access and deletes from two round trips", async () => {
    results.push([[viewer], [expenseRow]]);
    results.push([[], [{ deleted: "1" }]]);
    const response = await expenseDetail.DELETE(remove(url), { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps 401 for an expired session", async () => {
    results.push([[]]);
    const response = await expenseDetail.DELETE(remove(url), { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 404 for a missing expense", async () => {
    results.push([[viewer], []]);
    const response = await expenseDetail.DELETE(remove(url), { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 403 for a non-member", async () => {
    results.push([[viewer], [{ ...expenseRow, is_member: false }]]);
    const response = await expenseDetail.DELETE(remove(url), { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps the conflict result when the delete does not match", async () => {
    results.push([[viewer], [expenseRow]]);
    results.push([[], [{ deleted: "0" }]]);
    const response = await expenseDetail.DELETE(remove(url), { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledTimes(2);
  });
});

describe("folded expense edit authentication", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("keeps 404 for a non-integer expense id before parsing the body", async () => {
    results.push([[viewer]]);
    const response = await expenseDetail.PATCH(patch("/api/expenses/not-a-number", {}),
      { params: Promise.resolve({ id: "not-a-number" }) });
    expect(response.status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an invalid body after session auth", async () => {
    results.push([[viewer]]);
    const response = await expenseDetail.PATCH(patch("/api/expenses/5", {}),
      { params: Promise.resolve({ id: "5" }) });
    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });
});
