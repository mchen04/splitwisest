import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { sql, transaction, jar, results, captured } = vi.hoisted(() => {
  const jar = new Map<string, string>();
  const results: unknown[][] = [];
  const captured: unknown[][] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => ({ text: strings.join("?"), values });
  const transaction = vi.fn(async (run: ((writer: typeof tx) => unknown) | unknown[]) => {
    if (typeof run === "function") captured.push(run(tx) as unknown[]);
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

const expenseDetail = await import("@/app/api/expenses/[id]/route");
const recurring = await import("@/app/api/groups/[id]/recurring/route");

const viewer = { id: "7", username: "alice", display_name: "Alice", invite_code: "invite" };
const updatedAt = "2026-10-01T00:00:00.000000Z";

const expenseRow = {
  group_id: "1",
  group_currency: "USD",
  amount_cents: "1000",
  currency: "USD",
  unit_id: null,
  converted_cents: "1000",
  fx_rate: "1",
  title: "Lunch",
  notes: "",
  split_method: "equal",
  date: "2026-10-01",
  updated_at: updatedAt,
  payer_name: "Alice",
  category_name: null,
  unit_name: null,
  shares: [
    { userId: 7, name: "Alice", shareCents: 501, rawInput: null },
    { userId: 8, name: "Bob", shareCents: 499, rawInput: null },
  ],
  is_member: true,
};

const members = [
  { user_id: "7", display_name: "Alice", category_allowed: true },
  { user_id: "8", display_name: "Bob", category_allowed: true },
];

const editBody = {
  title: "Lunch",
  amountCents: 1000,
  currency: "USD",
  date: "2026-10-01",
  payerId: 7,
  notes: "",
  splitMethod: "equal" as const,
  participants: [{ userId: 7 }, { userId: 8 }],
  expectedUpdatedAt: updatedAt,
};

function patch(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function edit(body: unknown = editBody, id = "5") {
  return expenseDetail.PATCH(patch(`/api/expenses/${id}`, body), { params: Promise.resolve({ id }) });
}

function create(body: unknown = {
  title: "Rent",
  amountCents: 50000,
  currency: "USD",
  payerId: 7,
  participantIds: [7, 8],
  notes: "",
  cadence: "monthly",
  startDate: "2026-11-01",
}) {
  return recurring.POST(post("/api/groups/1/recurring", body), { params: Promise.resolve({ id: "1" }) });
}

beforeEach(() => {
  sql.mockClear();
  transaction.mockClear();
  jar.clear();
  jar.set("sw_session", "a".repeat(64));
  results.length = 0;
  captured.length = 0;
});

describe("folded expense edit", () => {
  it("loads authorization, actors, snapshots and names in one read before the write", async () => {
    results.push([[viewer], [], [expenseRow], members, [], []]);
    results.push([[], [{ updated: "1" }]]);

    const response = await edit();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(captured[0]).toHaveLength(6);
  });

  it("preserves the stored share split for an unchanged edit", async () => {
    results.push([[viewer], [], [expenseRow], members, [], []]);
    results.push([[], [{ updated: "1" }]]);

    await edit();

    const writeShares = captured[1].map((query) => JSON.stringify((query as { values: unknown[] }).values)).join(" ");
    expect(writeShares).toContain('\\"share_cents\\":501');
    expect(writeShares).toContain('\\"share_cents\\":499');
  });

  it("keeps 401 without a database request", async () => {
    jar.clear();
    expect((await edit()).status).toBe(401);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("keeps 404 for a non-integer expense id", async () => {
    results.push([[viewer]]);
    expect((await edit(editBody, "not-a-number")).status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 404 for a missing expense", async () => {
    results.push([[viewer], [], [], [], [], []]);
    expect((await edit()).status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 403 for a non-member", async () => {
    results.push([[viewer], [], [{ ...expenseRow, is_member: false }], members, [], []]);
    expect((await edit()).status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for a stale version token", async () => {
    results.push([[viewer], [], [expenseRow], members, [], []]);
    expect((await edit({ ...editBody, expectedUpdatedAt: "2026-10-02T00:00:00.000000Z" })).status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an unknown category", async () => {
    results.push([[viewer], [], [expenseRow], members.map((m) => ({ ...m, category_allowed: false })), [], []]);
    const response = await edit({ ...editBody, categoryId: 7 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown category" });
  });

  it("keeps 400 for a payer outside the group", async () => {
    results.push([[viewer], [], [expenseRow], [members[0]], [], []]);
    const response = await edit({ ...editBody, payerId: 8 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Payer must be a group member" });
  });

  it("keeps 400 for a participant outside the group", async () => {
    results.push([[viewer], [], [expenseRow], [members[0]], [], []]);
    const response = await edit({ ...editBody, participants: [{ userId: 7 }, { userId: 9 }] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "All participants must be group members" });
  });

  it("keeps 400 for duplicate participants", async () => {
    results.push([[viewer], [], [expenseRow], [members[0]], [], []]);
    const response = await edit({ ...editBody, participants: [{ userId: 7 }, { userId: 7 }] });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Duplicate participants" });
  });

  it("keeps 400 for an unknown unit", async () => {
    results.push([[viewer], [], [expenseRow], members, [], []]);
    const response = await edit({ ...editBody, unitId: 9 });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown unit for this group" });
    expect(transaction).toHaveBeenCalledOnce();
  });
});

describe("folded recurring expense creation", () => {
  const group = { id: "1", currency: "USD", category_name: null, category_allowed: true, is_member: true };

  it("loads the session, group, members and unit in one read before the write", async () => {
    results.push([[viewer], [group], [
      { user_id: "7", display_name: "Alice" },
      { user_id: "8", display_name: "Bob" },
    ], []]);
    results.push([[], [{ id: "41", updated_at_token: updatedAt }]]);

    const response = await create();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 41, recurring: {
      id: 41,
      title: "Rent",
      amountCents: 50000,
      currency: "USD",
      unitId: null,
      unitName: null,
      payerId: 7,
      payerName: "Alice",
      categoryId: null,
      categoryName: null,
      participantIds: [7, 8],
      notes: "",
      cadence: "monthly",
      nextDate: "2026-11-01",
      anchorDay: 1,
      active: true,
      updatedAt,
    } });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(captured[0]).toHaveLength(4);
  });

  it("keeps 401 without a database request", async () => {
    jar.clear();
    expect((await create()).status).toBe(401);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("keeps 404 for a missing group", async () => {
    results.push([[viewer], [], [], []]);
    expect((await create()).status).toBe(404);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 403 for a non-member", async () => {
    results.push([[viewer], [{ ...group, is_member: false }], [], []]);
    expect((await create()).status).toBe(403);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an invalid body after authorization", async () => {
    results.push([[viewer], [group], [{ user_id: "7" }], []]);
    expect((await create({ amountCents: -1 })).status).toBe(400);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it("keeps 400 for an unknown category", async () => {
    results.push([[viewer], [{ ...group, category_allowed: false }], [{ user_id: "7" }], []]);
    const response = await create({
      title: "Rent", amountCents: 50000, currency: "USD", payerId: 7,
      categoryId: 3, participantIds: [7], notes: "", cadence: "monthly", startDate: "2026-11-01",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown category" });
  });

  it("keeps 400 for a payer outside the group", async () => {
    results.push([[viewer], [group], [{ user_id: "7" }], []]);
    const response = await create({
      title: "Rent", amountCents: 50000, currency: "USD", payerId: 8,
      participantIds: [7], notes: "", cadence: "monthly", startDate: "2026-11-01",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Payer must be a group member" });
  });

  it("keeps 400 for a participant outside the group", async () => {
    results.push([[viewer], [group], [{ user_id: "7" }], []]);
    const response = await create({
      title: "Rent", amountCents: 50000, currency: "USD", payerId: 7,
      participantIds: [7, 9], notes: "", cadence: "monthly", startDate: "2026-11-01",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "All participants must be group members" });
  });

  it("keeps 400 for duplicate participants", async () => {
    results.push([[viewer], [group], [{ user_id: "7" }], []]);
    const response = await create({
      title: "Rent", amountCents: 50000, currency: "USD", payerId: 7,
      participantIds: [7, 7], notes: "", cadence: "monthly", startDate: "2026-11-01",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Duplicate participants" });
  });

  it("keeps 400 for an unknown unit", async () => {
    results.push([[viewer], [group], [{ user_id: "7" }], []]);
    const response = await create({
      title: "Rent", amountCents: 50000, currency: "USD", unitId: 9, payerId: 7,
      participantIds: [7], notes: "", cadence: "monthly", startDate: "2026-11-01",
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Unknown unit for this group" });
  });
});
