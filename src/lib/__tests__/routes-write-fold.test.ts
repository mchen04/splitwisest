import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar, results } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: (writer: typeof tx) => unknown) =>
    typeof run === "function" ? (run(tx), results.shift() ?? []) : []
  );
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
const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const group = { ...viewer, group_id: "1", is_member: true };

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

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
