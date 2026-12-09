import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { sql, transaction, jar, results, captured } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const captured: unknown[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: ((writer: typeof tx) => unknown) | unknown[]) => {
    const queries = typeof run === "function" ? run(tx) : run;
    captured.push(queries as unknown[]);
    return results.shift() ?? [];
  });
  const sql = Object.assign(vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    text: strings.join("?"), values,
  })), { transaction });
  return { sql, transaction, jar, results, captured };
});

vi.mock("@/lib/db", () => ({ sql }));
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: (key: string) => jar.has(key) ? { value: jar.get(key) } : undefined,
  set: (key: string, value: string) => jar.set(key, value),
}) }));

const { PATCH } = await import("@/app/api/recurring/[id]/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };

function patch(body: unknown) {
  return new NextRequest("http://localhost/api/recurring/21", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const body = {
  title: "Rent",
  amountCents: 120000,
  currency: "USD",
  unitId: null,
  payerId: 8,
  categoryId: 3,
  participantIds: [7, 8],
  notes: "",
  cadence: "monthly",
  nextDate: "2026-11-01",
  active: true,
  expectedUpdatedAt: "2026-10-01T00:00:00.000000Z",
};

beforeEach(() => {
  transaction.mockClear();
  jar.clear();
  jar.set("sw_session", "a".repeat(64));
  results.length = 0;
  captured.length = 0;
});

describe("recurring expense update", () => {
  it("returns the authoritative recurring record with changed payer, unit, category and currency", async () => {
    results.push([
      [viewer],
      [{ id: "21", group_id: "1", unit_id: "4", title: "Rent", group_currency: "EUR", is_member: true }],
      [],
      [{
        updated: 1,
        stale: false,
        duplicate_participants: false,
        payer_ok: true,
        participants_ok: true,
        category_ok: true,
        unit_ok: true,
        updated_at: "2026-10-02T09:30:15.123456Z",
        title: "Rent",
        amount_cents: "250000",
        currency: "EUR",
        unit_id: "4",
        payer_id: "8",
        payer_name: "Bob",
        unit_name: "Beach House",
        category_id: "3",
        category_name: "Housing",
        participant_ids: ["7", "8"],
        notes: "Split monthly",
        cadence: "monthly",
        next_date: "2026-12-01",
        anchor_day: "1",
        active: true,
      }],
    ]);

    const response = await PATCH(patch(body), { params: Promise.resolve({ id: "21" }) });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      updatedAt: "2026-10-02T09:30:15.123456Z",
      recurring: {
        id: 21,
        title: "Rent",
        amountCents: 250000,
        currency: "EUR",
        unitId: 4,
        unitName: "Beach House",
        payerId: 8,
        payerName: "Bob",
        categoryId: 3,
        categoryName: "Housing",
        participantIds: [7, 8],
        notes: "Split monthly",
        cadence: "monthly",
        nextDate: "2026-12-01",
        anchorDay: 1,
        active: true,
        updatedAt: "2026-10-02T09:30:15.123456Z",
      },
    });
    const queries = captured[0] as { text: string }[];
    expect(queries).toHaveLength(4);
    expect(queries[3].text).toContain("AS payer_name");
    expect(queries[3].text).toContain("AS unit_name");
    expect(queries[3].text).toContain("AS category_name");
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("returns 400 for a stale expectedUpdatedAt without a mutated record", async () => {
    results.push([
      [viewer],
      [{ id: "21", group_id: "1", unit_id: null, title: "Rent", group_currency: "USD", is_member: true }],
      [],
      [{
        updated: 0,
        stale: true,
        duplicate_participants: false,
        payer_ok: true,
        participants_ok: true,
        category_ok: true,
        unit_ok: true,
      }],
    ]);

    const response = await PATCH(patch({ ...body, expectedUpdatedAt: "2026-09-01T00:00:00.000000Z" }), {
      params: Promise.resolve({ id: "21" }),
    });

    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload).toEqual({ error: "Recurring expense changed, refresh and try again" });
    expect(payload.recurring).toBeUndefined();
  });
});
