import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar, results } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: ((writer: typeof tx) => unknown) | unknown[]) => {
    if (typeof run === "function") run(tx);
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next ?? [];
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

const meRoute = await import("@/app/api/me/route");
const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };

function patchMe(body: unknown = { displayName: "Alice New", username: "alice_new" }) {
  return meRoute.PATCH(new NextRequest("http://localhost/api/me", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}

function pgError(message: string, fields: { code?: string; constraint?: string } = {}) {
  return Object.assign(new Error(message), fields);
}

// Intent: SPLI-51 Goal (2) — PATCH /api/me maps only users username unique
// violations to 400 "That username is taken" and lets unrelated 23505 errors
// surface as 500 instead of misleading username-taken responses.
describe("PATCH /api/me unique violation handling", () => {
  beforeEach(() => {
    transaction.mockClear();
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
    results.length = 0;
  });

  it("updates display name and username on success", async () => {
    results.push([[viewer], [{ taken: false, updated: 1 }]]);
    const response = await patchMe();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user: { id: 7, username: "alice_new", displayName: "Alice New", inviteCode: "invite" },
    });
  });

  it.each([
    ["structured users_username_key", pgError("duplicate key value violates unique constraint \"users_username_key\"", { code: "23505", constraint: "users_username_key" })],
    ["structured users_lower_username_idx", pgError("duplicate key value violates unique constraint \"users_lower_username_idx\"", { code: "23505", constraint: "users_lower_username_idx" })],
    ["message-only users_username_key (code 23505)", pgError("duplicate key value violates unique constraint \"users_username_key\"", { code: "23505" })],
    ["message-only users_lower_username_idx (no code)", pgError("duplicate key value violates unique constraint \"users_lower_username_idx\"")],
  ])("returns 400 username-taken for %s", async (_label, err) => {
    results.push(err as unknown as unknown[]);
    const response = await patchMe();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "That username is taken" });
  });

  it.each([
    ["balance cache PK collision", pgError("duplicate key value violates unique constraint \"group_member_balance_cache_pkey\"", { code: "23505", constraint: "group_member_balance_cache_pkey" })],
    ["invite_code unique collision", pgError("duplicate key value violates unique constraint \"users_invite_code_key\"", { code: "23505", constraint: "users_invite_code_key" })],
    ["message-only balance cache PK collision", pgError("duplicate key value violates unique constraint \"group_member_balance_cache_pkey\"", { code: "23505" })],
    ["23505 with no constraint name", pgError("duplicate key value violates unique constraint", { code: "23505" })],
    ["non-23505 error mentioning username constraint", pgError("deadlock detected on unique constraint \"users_username_key\"", { code: "40P01", constraint: "users_username_key" })],
  ])("does not map %s to username-taken", async (_label, err) => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      results.push(err as unknown as unknown[]);
      const response = await patchMe();
      expect(response.status).toBe(500);
      expect(await response.json()).not.toEqual({ error: "That username is taken" });
    } finally {
      spy.mockRestore();
    }
  });
});
