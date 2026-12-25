import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

interface CapturedQuery {
  text: string;
  values: unknown[];
}

function flattenQuery(q: unknown): { text: string; values: unknown[] } {
  if (q && typeof q === "object" && "text" in q && "values" in q) {
    const query = q as CapturedQuery;
    const flatValues: unknown[] = [];
    const parts = query.text.split("?");
    let text = parts[0] ?? "";
    for (let i = 0; i < query.values.length; i++) {
      const value = query.values[i];
      if (value && typeof value === "object" && "text" in value && "values" in value) {
        const nested = flattenQuery(value);
        text += nested.text + (parts[i + 1] ?? "");
        flatValues.push(...nested.values);
      } else {
        text += "?" + (parts[i + 1] ?? "");
        flatValues.push(value);
      }
    }
    return { text, values: flatValues };
  }
  return { text: String(q), values: [] };
}

const { sql, transaction, jar, results, capturedTxs } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const capturedTxs: CapturedQuery[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]): CapturedQuery => ({
    text: strings.join("?"),
    values,
  });
  const transaction = vi.fn(async (run: ((writer: typeof tx) => unknown) | unknown[]) => {
    const queries = typeof run === "function" ? (run(tx) as CapturedQuery[]) : (run as CapturedQuery[]);
    capturedTxs.push(Array.isArray(queries) ? queries : []);
    return results.shift() ?? [];
  });
  const sql = Object.assign(
    vi.fn((strings: TemplateStringsArray, ...values: unknown[]): CapturedQuery => ({
      text: strings.join("?"),
      values,
    })),
    { transaction },
  );
  return { sql, transaction, jar, results, capturedTxs };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => (jar.has(key) ? { value: jar.get(key) } : undefined),
    set: (key: string, value: string) => jar.set(key, value),
  }),
}));

const settlementItem = await import("@/app/api/settlements/[id]/route");
const settlementList = await import("@/app/api/settlements/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const validVersion = "2026-10-01T12:00:00.000000Z";
const encodedVersion = encodeURIComponent(validVersion);

function remove(path: string) {
  return new NextRequest(`http://localhost${path}`, { method: "DELETE" });
}

function get(path: string) {
  return new NextRequest(`http://localhost${path}`, { method: "GET" });
}

describe("DELETE /api/settlements/[id] guards, locking, and direct alerts", () => {
  beforeEach(() => {
    transaction.mockClear();
    capturedTxs.length = 0;
    results.length = 0;
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
  });

  it("rejects missing or malformed session cookies before opening a transaction", async () => {
    jar.set("sw_session", "not-a-valid-token");
    const response = await settlementItem.DELETE(
      remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(401);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns 401 for an expired or deleted session", async () => {
    results.push([[], [], []]);
    const response = await settlementItem.DELETE(
      remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(401);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("acquires the advisory lock in a preceding statement and populates visibleUserIds on direct delete", async () => {
    results.push([[viewer], [{}], [{
      existed: true,
      authorized: true,
      members_ok: true,
      deleted: true,
      stale: false,
      group_id: null,
    }]]);
    const response = await settlementItem.DELETE(
      remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(transaction).toHaveBeenCalledOnce();

    const statements = capturedTxs[0].map((q) => flattenQuery(q));
    expect(statements).toHaveLength(3);

    expect(statements[0].text).toContain("FROM (");
    expect(statements[0].text).toContain("sessions");

    expect(statements[1].text).toContain("pg_advisory_xact_lock(LEAST(payer_id, recipient_id)::int, GREATEST(payer_id, recipient_id)::int)");
    expect(statements[1].text).toContain("pg_advisory_xact_lock(group_id::int)");
    expect(statements[1].text).toContain("FROM settlements");
    expect(statements[1].text).toContain("payer_id = (");
    expect(statements[1].values).toContain(42);

    expect(statements[2].text).toContain("existing_members_ok AS");
    expect(statements[2].text).toContain("DELETE FROM settlements");
    expect(statements[2].text).toContain("USING existing_members_ok");
    expect(statements[2].text).toContain("auto_reconcile_units");
    expect(statements[2].text).toContain("CASE WHEN del.group_id IS NULL THEN");
    expect(statements[2].text).toContain("'visibleUserIds', jsonb_build_array(del.payer_id::text, del.recipient_id::text)");
  });

  it("maps non-integer or out-of-range settlement ids to -1 and returns 404", async () => {
    for (const rawId of ["not-a-number", "0", "-5", "99999999999999999999"]) {
      capturedTxs.length = 0;
      results.push([[viewer], [], [{
        existed: false,
        authorized: false,
        members_ok: false,
        deleted: false,
        stale: false,
        group_id: null,
      }]]);
      const response = await settlementItem.DELETE(
        remove(`/api/settlements/${rawId}?expectedUpdatedAt=${encodedVersion}`),
        { params: Promise.resolve({ id: rawId }) },
      );
      expect(response.status).toBe(404);
      const lockStatement = flattenQuery(capturedTxs[0][1]);
      expect(lockStatement.values[0]).toBe(-1);
    }
  });

  it("returns 403 when the caller is not authorized to edit the settlement", async () => {
    results.push([[viewer], [{}], [{
      existed: true,
      authorized: false,
      members_ok: false,
      deleted: false,
      stale: false,
      group_id: "3",
    }]]);
    const response = await settlementItem.DELETE(
      remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "You can't edit this settlement" });
  });

  it("returns 400 when expectedUpdatedAt is missing on an authorized settlement", async () => {
    results.push([[viewer], [{}], [{
      existed: true,
      authorized: true,
      members_ok: true,
      deleted: false,
      stale: true,
      group_id: "3",
    }]]);
    const response = await settlementItem.DELETE(
      remove("/api/settlements/42"),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(400);
  });

  it("returns 400 former-member error when existing_members_ok blocks a group settlement delete (fresh or stale)", async () => {
    for (const stale of [false, true]) {
      results.push([[viewer], [{}], [{
        existed: true,
        authorized: true,
        members_ok: false,
        deleted: false,
        stale,
        group_id: "3",
      }]]);
      const response = await settlementItem.DELETE(
        remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
        { params: Promise.resolve({ id: "42" }) },
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "This settlement involves someone who has left the group",
      });
    }
  });

  it("returns 403 not-friends error when existing_members_ok blocks an unfriended direct settlement delete (fresh or stale)", async () => {
    for (const stale of [false, true]) {
      results.push([[viewer], [{}], [{
        existed: true,
        authorized: true,
        members_ok: false,
        deleted: false,
        stale,
        group_id: null,
      }]]);
      const response = await settlementItem.DELETE(
        remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
        { params: Promise.resolve({ id: "42" }) },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "You are not friends with this user",
      });
    }
  });

  it("returns 400 stale error when the settlement is eligible but expectedUpdatedAt does not match", async () => {
    results.push([[viewer], [{}], [{
      existed: true,
      authorized: true,
      members_ok: true,
      deleted: false,
      stale: true,
      group_id: "3",
    }]]);
    const response = await settlementItem.DELETE(
      remove(`/api/settlements/42?expectedUpdatedAt=${encodedVersion}`),
      { params: Promise.resolve({ id: "42" }) },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Settlement changed, refresh and try again",
    });
  });
});

describe("GET /api/settlements unfriended direct settlement filtering", () => {
  beforeEach(() => {
    transaction.mockClear();
    capturedTxs.length = 0;
    results.length = 0;
    jar.clear();
    jar.set("sw_session", "a".repeat(64));
  });

  it("filters direct settlements through friendships while keeping group member settlements", async () => {
    results.push([
      [viewer],
      [{
        id: "12",
        group_id: null,
        group_name: null,
        payer_id: "7",
        recipient_id: "9",
        amount_cents: "2500",
        currency: "USD",
        unit_id: null,
        unit_name: null,
        settled_date: "2026-10-01",
        note: "Direct coffee",
        updated_at_token: validVersion,
        payer_name: "Alice",
        recipient_name: "Bob",
      }],
    ]);
    const response = await settlementList.GET(get("/api/settlements?friendId=9"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      settlements: [{
        id: 12,
        groupId: null,
        groupName: null,
        payerId: 7,
        recipientId: 9,
        payerName: "Alice",
        recipientName: "Bob",
        amountCents: 2500,
        currency: "USD",
        unitId: null,
        unitName: null,
        date: "2026-10-01",
        note: "Direct coffee",
        updatedAt: validVersion,
      }],
    });

    const query = flattenQuery(capturedTxs[0][1]);
    expect(query.text).toContain("s.group_id IS NULL");
    expect(query.text).toContain("FROM friendships f");
    expect(query.text).toContain("f.user_a = LEAST(s.payer_id, s.recipient_id)");
    expect(query.text).toContain("f.user_b = GREATEST(s.payer_id, s.recipient_id)");
    expect(query.text).toContain("FROM group_members gm");
    expect(query.values).toContain(9);
  });
});
