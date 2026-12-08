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

const { POST } = await import("@/app/api/groups/[id]/recurring/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };

function post(body: unknown) {
  return new NextRequest("http://localhost/api/groups/1/recurring", {
    method: "POST",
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

describe("recurring expense creation parity", () => {
  it("returns the payer's name and category, plus top-level id, when the payer is another member", async () => {
    results.push([
      [viewer],
      [{ id: "1", currency: "USD", category_name: "Groceries", category_allowed: true, is_member: true }],
      [
        { user_id: "7", display_name: "Alice" },
        { user_id: "8", display_name: "Bob" },
      ],
      [],
    ]);
    results.push([
      [],
      [{ id: "21", updated_at_token: "2026-10-01T00:00:00.000000Z" }],
    ]);

    const response = await POST(post({
      title: "Rent",
      amountCents: 120000,
      currency: "USD",
      payerId: 8,
      categoryId: 3,
      participantIds: [7, 8],
      voice: undefined,
      notes: "",
      cadence: "monthly",
      startDate: "2026-11-01",
    }), { params: Promise.resolve({ id: "1" }) });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 21,
      recurring: {
        id: 21,
        title: "Rent",
        amountCents: 120000,
        currency: "USD",
        unitId: null,
        unitName: null,
        payerId: 8,
        payerName: "Bob",
        categoryId: 3,
        categoryName: "Groceries",
        participantIds: [7, 8],
        notes: "",
        cadence: "monthly",
        nextDate: "2026-11-01",
        anchorDay: 1,
        active: true,
        updatedAt: "2026-10-01T00:00:00.000000Z",
      },
    });
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it("keeps the top-level id and a null category when none is set", async () => {
    results.push([
      [viewer],
      [{ id: "1", currency: "USD", category_name: null, category_allowed: true, is_member: true }],
      [{ user_id: "7", display_name: "Alice" }],
      [],
    ]);
    results.push([[], [{ id: "22", updated_at_token: "2026-10-02T00:00:00.000000Z" }]]);

    const response = await POST(post({
      title: "Rent",
      amountCents: 5000,
      currency: "USD",
      payerId: 7,
      participantIds: [7],
      notes: "",
      cadence: "weekly",
      startDate: "2026-11-02",
    }), { params: Promise.resolve({ id: "1" }) });

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.id).toBe(22);
    expect(payload.recurring.payerName).toBe("Alice");
    expect(payload.recurring.categoryName).toBeNull();
  });
});
