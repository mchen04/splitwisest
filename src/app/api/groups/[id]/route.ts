import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { suggestSettlements } from "@/lib/balances";
import { materializeRecurring } from "@/lib/expenses";
import { requireGroupViewerVersions } from "@/lib/groups";
import { computeUnitBalancesFromAggregates, parseUnitAggregates } from "@/lib/units";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  let group = await requireGroupViewerVersions((await params).id, true);
  const groupId = group.id;

  if (group.versions.recurringDue) {
    await materializeRecurring(groupId);
    group = await requireGroupViewerVersions(String(groupId), true);
  }
  const { members, balances } = group;
  const suggestions = suggestSettlements(balances);
  const memberIds = members.map((member) => member.id);
  const aggregate = parseUnitAggregates(group.unitData);
  const unitBalances = aggregate.units.map((unit) => {
    const result = computeUnitBalancesFromAggregates(
      memberIds,
      unit.id,
      unit.name,
      aggregate.totals.filter((row) => row.unitId === unit.id),
      aggregate.directed.filter((row) => row.unitId === unit.id),
      group.autoReconcileUnits
    );
    const displayName = new Map([
      ...members.map((member) => [member.id, member.displayName] as const),
      ...aggregate.people.map((person) => [person.userId, person.displayName] as const),
    ]);
    return {
      unitId: unit.id,
      name: unit.name,
      reconcile: group.autoReconcileUnits,
      nets: result.nets.map((row) => ({ ...row, displayName: displayName.get(row.userId) ?? "" })),
      gross: result.gross,
      transfers: result.transfers,
      obligations: result.obligations,
    };
  });
  const unitPeople = [...new Map(unitBalances.flatMap((unit) => unit.nets)
    .map((row) => [row.userId, row.displayName] as const)).entries()]
    .map(([userId, displayName]) => ({ userId, displayName }));

  return privateJson(req, {
    group: {
      id: groupId,
      name: group.name,
      currency: group.currency,
      inviteCode: group.inviteCode,
      createdBy: group.createdBy,
      autoReconcileUnits: group.autoReconcileUnits,
      aiExpenseChatEnabled: Boolean(group.aiExpenseChatEnabled),
    },
    version: group.versions.detail,
    members,
    balances,
    suggestions,
    units: aggregate.units,
    unitBalances,
    unitPeople,
  });
});

const PatchBody = z.object({
  name: z.string().trim().min(1, "Group name is required").max(60).optional(),
  autoReconcileUnits: z.boolean().optional(),
});

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const parsed = PatchBody.safeParse(await req.json().catch(() => null));
  const rawId = (await params).id;
  const parsedGroupId = Number(rawId);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const name = parsed.success ? parsed.data.name : undefined;
  const autoReconcileUnits = parsed.success ? parsed.data.autoReconcileUnits : undefined;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  let reconcileIndex = -1;
  const results = await sql.transaction((tx) => {
    const queries = [
      tx`SELECT u.id, u.username, u.display_name, u.invite_code
        FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
        EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
        FROM groups g WHERE g.id = ${groupId}`,
    ];
    if (name !== undefined) {
      queries.push(tx`SELECT pg_advisory_xact_lock(${groupId}::int)`);
      queries.push(tx`
        WITH prev AS (
          SELECT name FROM groups WHERE id = ${groupId}
        ),
        upd AS (
          UPDATE groups SET name = ${name}
          WHERE id = ${groupId}
            AND EXISTS (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${viewer})
          RETURNING id
        ),
        t AS (
          SELECT 'renamed the group from "' || prev.name || '" to "' || ${name} || '"' AS action
          FROM prev
        ),
        a AS (
          INSERT INTO activity (group_id, actor_id, type, summary, data)
          SELECT ${groupId}, ${viewer}, 'group.renamed',
            (SELECT display_name FROM users WHERE id = ${viewer}) || ' ' || t.action,
            jsonb_build_object('actionText', t.action)
          FROM upd, t
          RETURNING 1
        )
        SELECT id FROM upd`);
    }
    if (autoReconcileUnits !== undefined) {
      queries.push(tx`SELECT pg_advisory_xact_lock(${groupId}::int)`);
      reconcileIndex = queries.length;
      queries.push(tx`
        WITH upd AS (
          UPDATE groups SET auto_reconcile_units = ${autoReconcileUnits}
          WHERE id = ${groupId}
            AND EXISTS (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${viewer})
          RETURNING auto_reconcile_units
        ),
        a AS (
          INSERT INTO activity (group_id, actor_id, type, summary, data)
          SELECT ${groupId}, ${viewer}, 'group.units_reconcile',
            (SELECT display_name FROM users WHERE id = ${viewer}) || ' ' ||
              CASE WHEN ${autoReconcileUnits} THEN 'turned on simplify unit balances'
                ELSE 'turned off simplify unit balances' END,
            jsonb_build_object('actionText',
              CASE WHEN ${autoReconcileUnits} THEN 'turned on simplify unit balances'
                ELSE 'turned off simplify unit balances' END)
          FROM upd
          RETURNING 1
        )
        SELECT (SELECT auto_reconcile_units FROM upd) AS enabled,
          EXISTS (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${viewer}) AS found`);
    }
    return queries;
  });
  const users = results[0];
  const groups = results[1];
  const reconciled = reconcileIndex >= 0 ? results[reconcileIndex] : undefined;
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (!parsed.success) throw parsed.error;
  if (name === undefined && autoReconcileUnits === undefined) badRequest("Nothing to update");
  return NextResponse.json({
    ok: true,
    autoReconcileUnits: reconciled?.[0]?.found ? Boolean(reconciled[0].enabled) : undefined,
  });
});

export const DELETE = handler(async (_req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsedGroupId = Number(rawId);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groups, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH can_delete AS (
      SELECT g.id
      FROM groups g
      WHERE g.id = ${groupId}
        AND g.created_by = ${viewer}
        AND NOT EXISTS (SELECT 1 FROM group_balance_rows(${groupId}) WHERE net_cents <> 0)
        AND NOT EXISTS (SELECT 1 FROM recurring_expenses WHERE group_id = ${groupId} AND active)
    ),
    del AS (
      DELETE FROM groups WHERE id IN (SELECT id FROM can_delete) RETURNING id
    )
    SELECT
      EXISTS(SELECT 1 FROM del) AS deleted,
      (SELECT COUNT(*)::int FROM group_balance_rows(${groupId}) WHERE net_cents <> 0) AS outstanding_balances,
      (SELECT COUNT(*)::int FROM recurring_expenses WHERE group_id = ${groupId} AND active) AS active_recurring`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (Number(group.created_by) !== Number(user.id)) forbidden("Only the group's creator can delete it");
  if (!rows[0]?.deleted && Number(rows[0]?.outstanding_balances ?? 0) > 0) {
    badRequest("Settle all balances in this group before deleting it");
  }
  if (!rows[0]?.deleted && Number(rows[0]?.active_recurring ?? 0) > 0) {
    badRequest("Stop all recurring expenses before deleting this group");
  }
  if (!rows[0]?.deleted) forbidden("Only the group's creator can delete it");
  return NextResponse.json({ ok: true });
});
