import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Query = { text: string; values: unknown[] };

const { sql, transaction, jar, store } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const store = {
    user: { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" } as Record<string, string> | null,
    notifications: [] as Array<{ id: number; userId: number; readAt: string | null; visible: boolean }>,
    queryTexts: [] as string[],
    queryCount: 0,
  };
  const tx = (strings: TemplateStringsArray, ...values: unknown[]): Query => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: unknown) => {
    const queries = (typeof run === "function" ? run(tx) : run) as Query[];
    store.queryTexts = queries.map((query) => query.text);
    store.queryCount = queries.length;
    const update = queries[1];
    const read = update.values[0] as boolean;
    const success = update.values[2] as boolean;
    const id = update.values[3] as number | null;
    const throughId = update.values[4] as number | null;
    if (success) {
      for (const notification of store.notifications) {
        const matches = notification.id === id || (throughId !== null && notification.id <= throughId);
        if (notification.visible && matches) notification.readAt = read ? "2026-12-08T00:00:00.000Z" : null;
      }
    }
    const unread = store.notifications.filter((n) => n.userId === 7 && n.visible && n.readAt === null).length;
    return [store.user ? [store.user] : [], [], [{ unread }]];
  });
  const sql = Object.assign(vi.fn((strings: TemplateStringsArray, ...values: unknown[]): Query => ({ text: strings.join("?"), values })), { transaction });
  return { sql, transaction, jar, store };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string) => jar.set(key, value),
}) }));

const { PATCH } = await import("@/app/api/notifications/route");

function patch(body: unknown) {
  return new NextRequest("http://localhost/api/notifications", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("notification mark-read unread count", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    store.user = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
    store.notifications = [
      { id: 4, userId: 7, readAt: null, visible: true },
      { id: 6, userId: 7, readAt: null, visible: true },
      { id: 9, userId: 7, readAt: null, visible: true },
      { id: 12, userId: 7, readAt: "2026-12-07T00:00:00.000Z", visible: true },
      { id: 13, userId: 8, readAt: null, visible: true },
    ];
    store.queryTexts = [];
    store.queryCount = 0;
  });

  it("returns the remaining count when a newer unread notification exceeds throughId", async () => {
    const response = await PATCH(patch({ throughId: 6, read: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unreadCount: 1 });
    expect(store.notifications.find((n) => n.id === 9)?.readAt).toBeNull();
    expect(store.notifications.find((n) => n.id === 4)?.readAt).not.toBeNull();
    expect(transaction).toHaveBeenCalledOnce();
    expect(store.queryCount).toBe(3);
    expect(store.queryTexts[2]).toMatch(/read_at IS NULL/);
    expect(store.queryTexts[2]).toMatch(/notification_visible/);
  });

  it("returns zero when no unread notification exceeds throughId", async () => {
    const response = await PATCH(patch({ throughId: 12, read: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unreadCount: 0 });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("returns the updated count when marking a single notification unread", async () => {
    const response = await PATCH(patch({ id: 12, read: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, unreadCount: 4 });
    expect(store.notifications.find((n) => n.id === 12)?.readAt).toBeNull();
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps the 401 without returning a count when the session is expired", async () => {
    store.user = null;
    const response = await PATCH(patch({ id: 12, read: true }));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Not authenticated" });
  });
});
