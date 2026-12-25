import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

function isLoopbackUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(raw).hostname);
  } catch {
    return false;
  }
}

const hasLocalDb =
  isLoopbackUrl(process.env.DATABASE_URL) && isLoopbackUrl(process.env.NEON_LOCAL_PROXY);

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (key: string) => (jar.has(key) ? { value: jar.get(key) } : undefined),
    set: (key: string, value: string) => jar.set(key, value),
  }),
}));

interface FixtureUser {
  id: number;
  username: string;
  displayName: string;
  token: string;
}

describe.skipIf(!hasLocalDb)("settlement delete and history real-Postgres regressions", () => {
  const suffix = randomBytes(5).toString("hex");
  const createdUserIds: number[] = [];
  const createdGroupIds: number[] = [];

  async function deps() {
    const [
      { sql },
      { createSession, hashPassword, newInviteCode },
      { deleteSettlementForViewer },
      settlementItem,
      settlementList,
      activityRoute,
      syncRoute,
    ] = await Promise.all([
      import("@/lib/db"),
      import("@/lib/auth"),
      import("@/lib/settlements"),
      import("@/app/api/settlements/[id]/route"),
      import("@/app/api/settlements/route"),
      import("@/app/api/activity/route"),
      import("@/app/api/sync/route"),
    ]);
    return {
      sql,
      createSession,
      hashPassword,
      newInviteCode,
      deleteSettlementForViewer,
      settlementItem,
      settlementList,
      activityRoute,
      syncRoute,
    };
  }

  function actAs(user: FixtureUser) {
    jar.clear();
    jar.set("sw_session", user.token);
  }

  async function createUser(role: string): Promise<FixtureUser> {
    const { sql, createSession, hashPassword, newInviteCode } = await deps();
    const username = `sdel_${role}_${suffix}_${createdUserIds.length}`;
    const displayName = `SDel ${role}`;
    const rows = await sql`
      INSERT INTO users (username, display_name, password_hash, invite_code)
      VALUES (${username}, ${displayName}, ${hashPassword("fixture-pass-123")}, ${newInviteCode()})
      RETURNING id`;
    const id = Number(rows[0].id);
    createdUserIds.push(id);
    const token = await createSession(id);
    return { id, username, displayName, token };
  }

  async function makeFriends(a: FixtureUser, b: FixtureUser) {
    const { sql } = await deps();
    const userA = Math.min(a.id, b.id);
    const userB = Math.max(a.id, b.id);
    await sql`INSERT INTO friendships (user_a, user_b) VALUES (${userA}, ${userB}) ON CONFLICT DO NOTHING`;
  }

  async function removeFriendship(a: FixtureUser, b: FixtureUser) {
    const { sql } = await deps();
    const userA = Math.min(a.id, b.id);
    const userB = Math.max(a.id, b.id);
    await sql`DELETE FROM friendships WHERE user_a = ${userA} AND user_b = ${userB}`;
  }

  async function createGroup(owner: FixtureUser, members: FixtureUser[], autoReconcileUnits = true) {
    const { sql, newInviteCode } = await deps();
    const rows = await sql`
      INSERT INTO groups (name, currency, invite_code, created_by, auto_reconcile_units)
      VALUES (${`SDel Group ${suffix} ${createdGroupIds.length}`}, 'USD', ${newInviteCode()}, ${owner.id}, ${autoReconcileUnits})
      RETURNING id`;
    const groupId = Number(rows[0].id);
    createdGroupIds.push(groupId);
    for (const member of members) {
      await sql`
        INSERT INTO group_members (group_id, user_id, role)
        VALUES (${groupId}, ${member.id}, ${member.id === owner.id ? "owner" : "member"})`;
    }
    return groupId;
  }

  async function createUnit(groupId: number, name: string, creator: FixtureUser) {
    const { sql } = await deps();
    const rows = await sql`
      INSERT INTO group_units (group_id, name, created_by)
      VALUES (${groupId}, ${name}, ${creator.id})
      RETURNING id`;
    return Number(rows[0].id);
  }

  async function insertSettlement(args: {
    groupId: number | null;
    payerId: number;
    recipientId: number;
    createdBy: number;
    amountCents: number;
    unitId?: number | null;
    note?: string;
  }) {
    const { sql } = await deps();
    const rows = await sql`
      INSERT INTO settlements (group_id, payer_id, recipient_id, amount_cents, currency, converted_cents, unit_id, settled_date, note, created_by)
      VALUES (
        ${args.groupId}, ${args.payerId}, ${args.recipientId}, ${args.amountCents}, 'USD',
        ${args.amountCents}, ${args.unitId ?? null}, CURRENT_DATE, ${args.note ?? "fixture"}, ${args.createdBy}
      )
      RETURNING id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`;
    return { id: Number(rows[0].id), updatedAt: String(rows[0].updated_at) };
  }

  async function insertExpense(args: {
    groupId: number;
    payerId: number;
    amountCents: number;
    unitId?: number | null;
    shares: { userId: number; shareCents: number }[];
  }) {
    const { sql } = await deps();
    const userIds = args.shares.map((s) => s.userId);
    const shareCents = args.shares.map((s) => s.shareCents);
    // Insert expense and all shares in one statement so deferred trigger expense_shares_sum_check sees the complete sum.
    const rows = await sql`
      WITH exp AS (
        INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate, unit_id, expense_date, payer_id, created_by, split_method)
        VALUES (
          ${args.groupId}, 'Fixture expense', ${args.amountCents}, 'USD',
          ${args.amountCents}, 1, ${args.unitId ?? null}, CURRENT_DATE, ${args.payerId}, ${args.payerId}, 'exact'
        )
        RETURNING id
      ),
      ins_shares AS (
        INSERT INTO expense_shares (expense_id, user_id, share_cents)
        SELECT exp.id, u.user_id, u.share_cents
        FROM exp
        CROSS JOIN unnest(${userIds}::bigint[], ${shareCents}::bigint[]) AS u(user_id, share_cents)
        RETURNING 1
      )
      SELECT id FROM exp`;
    return Number(rows[0].id);
  }

  async function waitForAdvisoryLock(
    check: () => Promise<boolean>,
    timeoutMs = 500,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  beforeEach(() => {
    jar.clear();
  });

  afterAll(async () => {
    if (!hasLocalDb) return;
    const { sql } = await deps();
    if (createdGroupIds.length > 0) {
      await sql`DELETE FROM groups WHERE id = ANY(${createdGroupIds})`;
    }
    if (createdUserIds.length > 0) {
      await sql`DELETE FROM group_members WHERE user_id = ANY(${createdUserIds})`;
      await sql`DELETE FROM activity WHERE actor_id = ANY(${createdUserIds})`;
      await sql`DELETE FROM settlements WHERE payer_id = ANY(${createdUserIds}) OR recipient_id = ANY(${createdUserIds}) OR created_by = ANY(${createdUserIds})`;
      await sql`DELETE FROM friendships WHERE user_a = ANY(${createdUserIds}) OR user_b = ANY(${createdUserIds})`;
      await sql`DELETE FROM users WHERE id = ANY(${createdUserIds})`;
    }
  });

  it("blocks deleting a former-member group money settlement and keeps unrelated balances intact", async () => {
    const { sql, settlementItem } = await deps();
    const alice = await createUser("gm_alice");
    const bob = await createUser("gm_bob");
    const carol = await createUser("gm_carol");
    const groupId = await createGroup(alice, [alice, bob, carol]);

    // Carol pays $100 for Alice, Alice pays $50 for Bob, Bob pays Alice $50 -> Carol +$100, Alice -$100, Bob $0.
    await insertExpense({
      groupId,
      payerId: carol.id,
      amountCents: 10000,
      shares: [{ userId: alice.id, shareCents: 10000 }],
    });
    await insertExpense({
      groupId,
      payerId: alice.id,
      amountCents: 5000,
      shares: [{ userId: bob.id, shareCents: 5000 }],
    });
    const payment = await insertSettlement({
      groupId,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: bob.id,
      amountCents: 5000,
    });

    await sql`DELETE FROM group_members WHERE group_id = ${groupId} AND user_id = ${bob.id}`;
    const expectedBalances = [
      { user_id: alice.id, net_cents: -10000 },
      { user_id: carol.id, net_cents: 10000 },
    ].sort((a, b) => a.user_id - b.user_id);
    const balancesBefore = await sql`
      SELECT user_id::int AS user_id, net_cents::int AS net_cents
      FROM group_balance_rows(${groupId}) ORDER BY user_id`;
    expect(balancesBefore).toEqual(expectedBalances);

    actAs(alice);
    const response = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${payment.id}?expectedUpdatedAt=${encodeURIComponent(payment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(payment.id) }) },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "This settlement involves someone who has left the group",
    });

    const stillPresent = await sql`SELECT id FROM settlements WHERE id = ${payment.id}`;
    expect(stillPresent).toHaveLength(1);

    const balancesAfter = await sql`
      SELECT user_id::int AS user_id, net_cents::int AS net_cents
      FROM group_balance_rows(${groupId}) ORDER BY user_id`;
    expect(balancesAfter).toEqual(expectedBalances);

    const deleteActivity = await sql`
      SELECT id FROM activity WHERE group_id = ${groupId} AND type = 'settlement.deleted'`;
    expect(deleteActivity).toHaveLength(0);
  });

  it("blocks former-member auto-reconciled custom-unit deletes while allowing non-auto-reconciled party deletes", async () => {
    const { sql, settlementItem } = await deps();
    const alice = await createUser("unit_alice");
    const bob = await createUser("unit_bob");
    const carol = await createUser("unit_carol");

    const autoGroupId = await createGroup(alice, [alice, bob], true);
    const autoUnitId = await createUnit(autoGroupId, "drinks", alice);
    const autoPayment = await insertSettlement({
      groupId: autoGroupId,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: alice.id,
      amountCents: 200,
      unitId: autoUnitId,
    });
    await sql`DELETE FROM group_members WHERE group_id = ${autoGroupId} AND user_id = ${bob.id}`;

    actAs(alice);
    const autoRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${autoPayment.id}?expectedUpdatedAt=${encodeURIComponent(autoPayment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(autoPayment.id) }) },
    );
    expect(autoRes.status).toBe(400);
    expect(await autoRes.json()).toEqual({
      error: "This settlement involves someone who has left the group",
    });
    expect(await sql`SELECT id FROM settlements WHERE id = ${autoPayment.id}`).toHaveLength(1);

    const offGroupId = await createGroup(alice, [alice, bob, carol], false);
    const offUnitId = await createUnit(offGroupId, "coffees", alice);
    await insertExpense({
      groupId: offGroupId,
      payerId: alice.id,
      amountCents: 1000,
      unitId: offUnitId,
      shares: [{ userId: alice.id, shareCents: 500 }, { userId: bob.id, shareCents: 500 }],
    });
    await insertExpense({
      groupId: offGroupId,
      payerId: bob.id,
      amountCents: 1000,
      unitId: offUnitId,
      shares: [{ userId: alice.id, shareCents: 500 }, { userId: bob.id, shareCents: 500 }],
    });
    const recipientSidePayment = await insertSettlement({
      groupId: offGroupId,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: carol.id,
      amountCents: 200,
      unitId: offUnitId,
    });
    const payerSidePayment = await insertSettlement({
      groupId: offGroupId,
      payerId: alice.id,
      recipientId: bob.id,
      createdBy: alice.id,
      amountCents: 200,
      unitId: offUnitId,
    });
    await sql`DELETE FROM group_members WHERE group_id = ${offGroupId} AND user_id = ${bob.id}`;

    actAs(carol);
    const nonPartyRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${recipientSidePayment.id}?expectedUpdatedAt=${encodeURIComponent(recipientSidePayment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(recipientSidePayment.id) }) },
    );
    expect(nonPartyRes.status).toBe(400);
    expect(await sql`SELECT id FROM settlements WHERE id = ${recipientSidePayment.id}`).toHaveLength(1);

    actAs(bob);
    const formerActorRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${recipientSidePayment.id}?expectedUpdatedAt=${encodeURIComponent(recipientSidePayment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(recipientSidePayment.id) }) },
    );
    expect(formerActorRes.status).toBe(403);
    expect(await sql`SELECT id FROM settlements WHERE id = ${recipientSidePayment.id}`).toHaveLength(1);

    // Preserves the former-member non-auto-reconciled repayment delete required by scripts/verify-units.ts:588.
    actAs(alice);
    const recipientDelRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${recipientSidePayment.id}?expectedUpdatedAt=${encodeURIComponent(recipientSidePayment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(recipientSidePayment.id) }) },
    );
    expect(recipientDelRes.status).toBe(200);
    expect(await sql`SELECT id FROM settlements WHERE id = ${recipientSidePayment.id}`).toHaveLength(0);

    const payerDelRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${payerSidePayment.id}?expectedUpdatedAt=${encodeURIComponent(payerSidePayment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(payerSidePayment.id) }) },
    );
    expect(payerDelRes.status).toBe(200);
    expect(await sql`SELECT id FROM settlements WHERE id = ${payerSidePayment.id}`).toHaveLength(0);
  });

  it("blocks deleting unfriended direct settlements and filters them from GET /api/settlements", async () => {
    const { sql, settlementItem, settlementList } = await deps();
    const alice = await createUser("uf_alice");
    const bob = await createUser("uf_bob");
    await makeFriends(alice, bob);
    const sharedGroupId = await createGroup(alice, [alice, bob]);

    const direct = await insertSettlement({
      groupId: null,
      payerId: alice.id,
      recipientId: bob.id,
      createdBy: alice.id,
      amountCents: 1500,
      note: "direct before unfriend",
    });
    const groupPayment = await insertSettlement({
      groupId: sharedGroupId,
      payerId: alice.id,
      recipientId: bob.id,
      createdBy: alice.id,
      amountCents: 2000,
      note: "group payment",
    });

    actAs(alice);
    const beforeList = await (await settlementList.GET(
      new NextRequest(`http://localhost/api/settlements?friendId=${bob.id}`),
    )).json() as { settlements: { id: number }[] };
    expect(beforeList.settlements.map((s) => s.id)).toEqual(expect.arrayContaining([direct.id, groupPayment.id]));

    await removeFriendship(alice, bob);

    for (const path of ["/api/settlements", `/api/settlements?friendId=${bob.id}`]) {
      const afterList = await (await settlementList.GET(
        new NextRequest(`http://localhost${path}`),
      )).json() as { settlements: { id: number }[] };
      const ids = afterList.settlements.map((s) => s.id);
      expect(ids).not.toContain(direct.id);
      expect(ids).toContain(groupPayment.id);
    }

    for (const token of [direct.updatedAt, "2020-01-01T00:00:00.000000Z"]) {
      const delRes = await settlementItem.DELETE(
        new NextRequest(`http://localhost/api/settlements/${direct.id}?expectedUpdatedAt=${encodeURIComponent(token)}`, {
          method: "DELETE",
        }),
        { params: Promise.resolve({ id: String(direct.id) }) },
      );
      expect(delRes.status).toBe(403);
      expect(await delRes.json()).toEqual({ error: "You are not friends with this user" });
    }
    expect(await sql`SELECT id FROM settlements WHERE id = ${direct.id}`).toHaveLength(1);
    expect(await sql`
      SELECT id FROM activity WHERE group_id IS NULL AND actor_id = ${alice.id} AND type = 'settlement.deleted'`).toHaveLength(0);
  });

  it("populates visibleUserIds on direct settlement delete so counterparty activity, sync cursor, and notification fire", async () => {
    const { sql, settlementItem, activityRoute, syncRoute } = await deps();
    const alice = await createUser("notif_alice");
    const bob = await createUser("notif_bob");
    await makeFriends(alice, bob);

    const direct = await insertSettlement({
      groupId: null,
      payerId: alice.id,
      recipientId: bob.id,
      createdBy: alice.id,
      amountCents: 3300,
    });

    actAs(bob);
    const syncBefore = await (await syncRoute.GET(new NextRequest("http://localhost/api/sync"))).json() as {
      activityCursor: number;
      notificationCursor: number;
    };

    actAs(alice);
    const delRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${direct.id}?expectedUpdatedAt=${encodeURIComponent(direct.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(direct.id) }) },
    );
    expect(delRes.status).toBe(200);
    expect(await sql`SELECT id FROM settlements WHERE id = ${direct.id}`).toHaveLength(0);

    const activityRows = await sql`
      SELECT id, group_id, actor_id, type, summary, data
      FROM activity
      WHERE group_id IS NULL AND actor_id = ${alice.id} AND type = 'settlement.deleted'
      ORDER BY id DESC LIMIT 1`;
    expect(activityRows).toHaveLength(1);
    const activityId = Number(activityRows[0].id);
    expect(activityRows[0].data).toEqual({
      visibleUserIds: [String(alice.id), String(bob.id)],
      actionText: "deleted a recorded payment",
    });

    const bobNotifs = await sql`
      SELECT user_id::int AS user_id, type, title, href
      FROM notifications
      WHERE event_key = ${`activity:${activityId}`}`;
    expect(bobNotifs).toEqual([{
      user_id: bob.id,
      type: "settlement.deleted",
      title: "Payment deleted",
      href: "/balances",
    }]);

    actAs(bob);
    const bobActivity = await (await activityRoute.GET(
      new NextRequest(`http://localhost/api/activity?since=${syncBefore.activityCursor}`),
    )).json() as { activity: { id: number; type: string; actionText: string }[] };
    expect(bobActivity.activity.some((a) => a.id === activityId && a.type === "settlement.deleted")).toBe(true);

    const syncAfter = await (await syncRoute.GET(new NextRequest("http://localhost/api/sync"))).json() as {
      activityCursor: number;
      notificationCursor: number;
    };
    expect(syncAfter.activityCursor).toBeGreaterThanOrEqual(activityId);
    expect(syncAfter.notificationCursor).toBeGreaterThan(syncBefore.notificationCursor);
  });

  it("allows active-member group settlement delete with group activity/notification and rejects stale version", async () => {
    const { sql, settlementItem } = await deps();
    const alice = await createUser("act_alice");
    const bob = await createUser("act_bob");
    const groupId = await createGroup(alice, [alice, bob]);
    const payment = await insertSettlement({
      groupId,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: alice.id,
      amountCents: 2500,
    });

    actAs(alice);
    const staleRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${payment.id}?expectedUpdatedAt=${encodeURIComponent("2020-01-01T00:00:00.000000Z")}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(payment.id) }) },
    );
    expect(staleRes.status).toBe(400);
    expect(await staleRes.json()).toEqual({ error: "Settlement changed, refresh and try again" });
    expect(await sql`SELECT id FROM settlements WHERE id = ${payment.id}`).toHaveLength(1);

    const okRes = await settlementItem.DELETE(
      new NextRequest(`http://localhost/api/settlements/${payment.id}?expectedUpdatedAt=${encodeURIComponent(payment.updatedAt)}`, {
        method: "DELETE",
      }),
      { params: Promise.resolve({ id: String(payment.id) }) },
    );
    expect(okRes.status).toBe(200);
    expect(await sql`SELECT id FROM settlements WHERE id = ${payment.id}`).toHaveLength(0);

    const activityRows = await sql`
      SELECT id, data FROM activity
      WHERE group_id = ${groupId} AND actor_id = ${alice.id} AND type = 'settlement.deleted'
      ORDER BY id DESC LIMIT 1`;
    expect(activityRows).toHaveLength(1);
    expect(activityRows[0].data).toEqual({ actionText: "deleted a recorded payment" });

    const notifs = await sql`
      SELECT user_id::int AS user_id, type, href
      FROM notifications WHERE event_key = ${`activity:${Number(activityRows[0].id)}`}`;
    expect(notifs).toEqual([{
      user_id: bob.id,
      type: "settlement.deleted",
      href: `/groups/${groupId}?tab=balances`,
    }]);
  });

  it("serializes concurrent group settlement delete behind member removal via preceding group advisory lock", async () => {
    const { sql, deleteSettlementForViewer } = await deps();
    const alice = await createUser("lock_g_alice");
    const bob = await createUser("lock_g_bob");
    const groupId = await createGroup(alice, [alice, bob]);
    const payment = await insertSettlement({
      groupId,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: alice.id,
      amountCents: 1200,
    });

    let removerDone = false;
    const remover = sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
      tx`SELECT pg_sleep(0.35)`,
      tx`DELETE FROM group_members WHERE group_id = ${groupId} AND user_id = ${bob.id}`,
    ]).then((res) => {
      removerDone = true;
      return res;
    });

    const lockHeld = await waitForAdvisoryLock(async () => {
      const locks = await sql`
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 1 AND classid = 0 AND objid = ${groupId} AND granted`;
      return locks.length > 0;
    });
    expect(lockHeld).toBe(true);
    expect(removerDone).toBe(false);

    const deletePromise = deleteSettlementForViewer(alice.token, payment.id, payment.updatedAt);
    const [, result] = await Promise.all([remover, deletePromise]);

    expect(result.existed).toBe(true);
    expect(result.authorized).toBe(true);
    expect(result.membersOk).toBe(false);
    expect(result.deleted).toBe(false);
    expect(await sql`SELECT id FROM settlements WHERE id = ${payment.id}`).toHaveLength(1);
  }, 10000);

  it("serializes concurrent direct settlement delete behind unfriend via preceding ordered-pair advisory lock", async () => {
    const { sql, deleteSettlementForViewer } = await deps();
    const alice = await createUser("lock_d_alice");
    const bob = await createUser("lock_d_bob");
    await makeFriends(alice, bob);
    const userA = Math.min(alice.id, bob.id);
    const userB = Math.max(alice.id, bob.id);
    const direct = await insertSettlement({
      groupId: null,
      payerId: bob.id,
      recipientId: alice.id,
      createdBy: alice.id,
      amountCents: 1800,
    });

    let unfriendDone = false;
    const unfriend = sql.transaction((tx) => [
      tx`SELECT pg_advisory_xact_lock(${userA}::int, ${userB}::int)`,
      tx`SELECT pg_sleep(0.35)`,
      tx`DELETE FROM friendships WHERE user_a = ${userA} AND user_b = ${userB}`,
    ]).then((res) => {
      unfriendDone = true;
      return res;
    });

    const lockHeld = await waitForAdvisoryLock(async () => {
      const locks = await sql`
        SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND objsubid = 2 AND classid = ${userA} AND objid = ${userB} AND granted`;
      return locks.length > 0;
    });
    expect(lockHeld).toBe(true);
    expect(unfriendDone).toBe(false);

    const deletePromise = deleteSettlementForViewer(alice.token, direct.id, direct.updatedAt);
    const [, result] = await Promise.all([unfriend, deletePromise]);

    expect(result.existed).toBe(true);
    expect(result.authorized).toBe(true);
    expect(result.membersOk).toBe(false);
    expect(result.deleted).toBe(false);
    expect(await sql`SELECT id FROM settlements WHERE id = ${direct.id}`).toHaveLength(1);
  }, 10000);
});
