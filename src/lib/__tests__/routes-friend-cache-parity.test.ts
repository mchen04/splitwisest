import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

const friendRequests = await import("@/app/api/friends/requests/route");
const friends = await import("@/app/api/friends/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const friendRow = { id: "2", display_name: "Bob", username: "bob", last_message_id: "5", read_message_id: "4" };
const groupRows = [
  { group_id: "9", group_name: "Trip", currency: "USD", user_id: "7", net_cents: "101" },
  { group_id: "9", group_name: "Trip", currency: "USD", user_id: "2", net_cents: "-101" },
];

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function remove(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  transaction.mockClear();
  jar.clear();
  jar.set("sw_session", "a".repeat(64));
  results.length = 0;
});

describe("friend request accept cache patch", () => {
  it("returns the accepted friend with real shared obligations and no remove permission", async () => {
    results.push([[viewer], [], [{ accepted: "1", already_friends: "0", inserted: "1", friend_id: "2" }]]);
    results.push([[friendRow], groupRows, []]);

    const response = await friendRequests.POST(post("/api/friends/requests", { requestId: 4, action: "accept" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      friend: {
        id: 2,
        displayName: "Bob",
        username: "bob",
        obligations: [{ groupId: 9, groupName: "Trip", currency: "USD", netCents: 101 }],
        netByCurrency: { USD: 101 },
        canRemoveFriend: false,
        unreadMessages: 1,
      },
    });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("allows removal when the pair has settled balances", async () => {
    results.push([[viewer], [], [{ accepted: "1", already_friends: "0", inserted: "1", friend_id: "2" }]]);
    results.push([[{ ...friendRow, last_message_id: "0", read_message_id: "0" }], [], []]);

    const response = await friendRequests.POST(post("/api/friends/requests", { requestId: 4, action: "accept" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      friend: {
        id: 2,
        displayName: "Bob",
        username: "bob",
        obligations: [],
        netByCurrency: {},
        canRemoveFriend: true,
        unreadMessages: 0,
      },
    });
  });
});

describe("friend removal relationship result", () => {
  it("reports a shared-group relationship after removal", async () => {
    results.push([[viewer], [
      { group_id: "9", group_name: "Trip", currency: "USD", user_id: "7", net_cents: "0" },
      { group_id: "9", group_name: "Trip", currency: "USD", user_id: "2", net_cents: "0" },
    ]]);
    results.push([[], [], [{ deleted: "1", direct_balance_count: "0", snapshot_ok: true, shared_group_count: "1" }]]);

    const response = await friends.DELETE(remove("/api/friends", { friendId: 2 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, relationship: "shared-group" });
  });

  it("reports no shared group when the only tie was the friendship", async () => {
    results.push([[viewer], []]);
    results.push([[], [], [{ deleted: "1", direct_balance_count: "0", snapshot_ok: true, shared_group_count: "0" }]]);

    const response = await friends.DELETE(remove("/api/friends", { friendId: 2 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, relationship: "none" });
  });
});
