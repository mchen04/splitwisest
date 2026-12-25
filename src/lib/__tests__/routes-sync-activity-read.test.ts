import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar, store } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const transaction = vi.fn();
  const sql = Object.assign(
    vi.fn<(strings: TemplateStringsArray, ...values: unknown[]) => unknown>(
      (strings, ...values) => ({
        text: strings.join("?"),
        values,
      }),
    ),
    { transaction },
  );
  const store = {
    get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    set: vi.fn((name: string, value: string) => {
      jar.set(name, value);
    }),
  };
  return { sql, transaction, jar, store };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({ cookies: async () => store }));

const syncRoute = await import("@/app/api/sync/route");
const activityRoute = await import("@/app/api/activity/route");
const readRoute = await import("@/app/api/read/route");

const VALID_TOKEN = "a".repeat(64);
const VIEWER = { id: "5", username: "alice", display_name: "Alice", invite_code: "inv12345" };

function postRead(body: unknown) {
  return new NextRequest("http://localhost/api/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Verify route contracts for the indexed MATERIALIZED/LATERAL/UNION/CTE
// rewrites of /api/sync, /api/activity, and POST /api/read without changing
// API responses or database round-trip counts.
describe("sync route short-circuit and cursor contract", () => {
  beforeEach(() => {
    sql.mockReset();
    transaction.mockReset();
    store.set.mockClear();
    jar.clear();
    jar.set("sw_session", VALID_TOKEN);
  });

  it("answers 401 without setting owner cookie when MATERIALIZED me returns zero rows", async () => {
    sql.mockResolvedValueOnce([]);
    const res = await syncRoute.GET(new NextRequest("http://localhost/api/sync"));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Not authenticated" });
    expect(store.set).not.toHaveBeenCalled();
    expect(sql).toHaveBeenCalledOnce();
  });

  it("returns all cursors and unread totals in one query and refreshes owner cookie", async () => {
    sql.mockResolvedValueOnce([{
      viewer_id: "5",
      act: "1200",
      msg: "4500",
      nudge: "9",
      req: "4",
      notification_cursor: "88",
      unread_notifications: "3",
      unread_messages: "2",
      unread_activity: "1",
      unread_nudges: "2",
      unread_requests: "1",
    }]);
    const res = await syncRoute.GET(new NextRequest("http://localhost/api/sync"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      activityCursor: 1200,
      messageCursor: 4500,
      nudgeCursor: 9,
      requestCursor: 4,
      notificationCursor: 88,
      unread: {
        messages: 2,
        activity: 1,
        nudges: 2,
        requests: 1,
        balances: 3,
        notifications: 3,
      },
    });
    expect(jar.get("sw_cache_owner")).toBe("5");
    expect(sql).toHaveBeenCalledOnce();
  });
});

describe("activity route indexed union paging contract", () => {
  beforeEach(() => {
    sql.mockClear();
    transaction.mockReset();
    store.set.mockClear();
    jar.clear();
    jar.set("sw_session", VALID_TOKEN);
  });

  it("returns mapped page rows with hasMore in one readSession transaction and bounds branchLimit safely", async () => {
    transaction.mockResolvedValueOnce([
      [VIEWER],
      [
        {
          id: "20",
          group_id: "3",
          group_name: "Trip",
          actor_id: "5",
          actor_name: "Alice",
          type: "expense.added",
          summary: "Alice added Lunch",
          data: { actionText: "added Lunch", payerId: 5, recipientId: 6 },
          created_at: "2026-12-25T10:00:00Z",
        },
        {
          id: "19",
          group_id: null,
          group_name: null,
          actor_id: "6",
          actor_name: "Bob",
          type: "settlement.recorded",
          summary: "Bob paid Alice $10",
          data: { payerId: 6, recipientId: 5 },
          created_at: "2026-12-25T09:00:00Z",
        },
      ],
    ]);
    const res = await activityRoute.GET(
      new NextRequest(`http://localhost/api/activity?since=10&limit=1&offset=${Number.MAX_SAFE_INTEGER}`),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      hasMore: true,
      activity: [{
        id: 20,
        groupId: 3,
        groupName: "Trip",
        actorId: 5,
        actorName: "Alice",
        actionText: "added Lunch",
        type: "expense.added",
        summary: "Alice added Lunch",
        payerId: 5,
        recipientId: 6,
        createdAt: "2026-12-25T10:00:00Z",
      }],
    });
    expect(transaction).toHaveBeenCalledOnce();
    const [queries] = transaction.mock.calls[0];
    expect(queries).toHaveLength(2);
    // Bound branchLimit parameters inside the activity query must remain safe integers.
    const activityQueryValues = queries[1].values as unknown[];
    const numericParams = activityQueryValues.filter((v): v is number => typeof v === "number");
    expect(numericParams.length).toBeGreaterThanOrEqual(4);
    for (const n of numericParams) {
      expect(Number.isSafeInteger(n)).toBe(true);
    }
    expect(jar.get("sw_cache_owner")).toBe("5");
  });
});

describe("POST /api/read single-statement CTE contract", () => {
  beforeEach(() => {
    sql.mockReset();
    transaction.mockReset();
    store.set.mockClear();
    jar.clear();
    jar.set("sw_session", VALID_TOKEN);
  });

  it("rejects missing or malformed session cookies before querying", async () => {
    jar.clear();
    expect((await readRoute.POST(postRead({ scope: "activity", lastId: 10 }))).status).toBe(401);
    jar.set("sw_session", "not-64-hex");
    expect((await readRoute.POST(postRead({ scope: "activity", lastId: 10 }))).status).toBe(401);
    expect(sql).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns 401 before 400 when both session and body are invalid", async () => {
    sql.mockResolvedValueOnce([]);
    const res = await readRoute.POST(postRead({ scope: "invalid", lastId: -5 }));
    expect(res.status).toBe(401);
    expect(store.set).not.toHaveBeenCalled();
    expect(sql).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns 400 after authenticating when body fails validation", async () => {
    sql.mockResolvedValueOnce([{ id: "5" }]);
    const res = await readRoute.POST(postRead({ scope: "invalid", lastId: 1 }));
    expect(res.status).toBe(400);
    expect(jar.get("sw_cache_owner")).toBe("5");
    expect(sql).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["activity", { scope: "activity", lastId: 500 }],
    ["group message", { scope: "msg:group:7", lastId: 250 }],
    ["direct message", { scope: "msg:dm:9", lastId: 300 }],
  ])("marks %s read in one CTE statement without sql.transaction", async (_label, body) => {
    sql.mockResolvedValueOnce([{ viewer_id: "5", allowed: true }]);
    const res = await readRoute.POST(postRead(body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(jar.get("sw_cache_owner")).toBe("5");
    expect(sql).toHaveBeenCalledOnce();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns 401 when the session is invalid for a valid scope", async () => {
    sql.mockResolvedValueOnce([]);
    const res = await readRoute.POST(postRead({ scope: "msg:group:7", lastId: 10 }));
    expect(res.status).toBe(401);
    expect(store.set).not.toHaveBeenCalled();
  });

  it("returns 403 when viewer is not allowed to mark a group or dm scope read", async () => {
    sql.mockResolvedValueOnce([{ viewer_id: "5", allowed: false }]);
    const res = await readRoute.POST(postRead({ scope: "msg:group:99", lastId: 10 }));
    expect(res.status).toBe(403);
    expect(jar.get("sw_cache_owner")).toBe("5");
    expect(sql).toHaveBeenCalledOnce();
  });
});
