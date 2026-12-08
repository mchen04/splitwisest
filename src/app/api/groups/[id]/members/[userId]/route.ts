import { NextRequest, NextResponse } from "next/server";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { formatUnitAmount } from "@/lib/units";

type Ctx = { params: Promise<{ id: string; userId: string }> };

export const DELETE = handler(async (_req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const { id, userId } = await params;
  const parsedGroupId = Number(id);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const targetId = Number(userId);
  const numericTargetId = Number.isInteger(targetId) ? targetId : -1;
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
    WITH member_balance AS (
      SELECT COALESCE((
        SELECT net_cents FROM group_balance_rows(${groupId}) WHERE user_id = ${numericTargetId}
      ), 0)::bigint AS net_cents
    ),
    active_recurring_refs AS (
      SELECT count(*)::int AS ref_count
      FROM recurring_expenses
      WHERE group_id = ${groupId}
        AND active
        AND (payer_id = ${numericTargetId} OR ${numericTargetId} = ANY(participant_ids))
    ),
    group_balance_refs AS (
      SELECT count(*)::int AS ref_count
      FROM group_obligation_allocations a
      JOIN group_obligations go ON go.id = a.obligation_id
      WHERE go.group_id = ${groupId} AND a.user_id = ${numericTargetId}
    ),
    unit_unsettled AS (
      SELECT unit_name, reconcile, net_cents, owes_cents, owed_cents
      FROM group_unit_member_unsettled(${groupId}, ${numericTargetId})
      LIMIT 1
    ),
    authorized AS (
      SELECT 1
      WHERE (
        (${numericTargetId} = ${viewer} AND NOT EXISTS (
          SELECT 1 FROM groups WHERE id = ${groupId} AND created_by = ${viewer}
        ))
        OR (${numericTargetId} <> ${viewer} AND EXISTS (
          SELECT 1 FROM groups WHERE id = ${groupId} AND created_by = ${viewer}
        ))
      )
      AND EXISTS (
        SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${numericTargetId}
      )
    ),
    del AS (
      DELETE FROM group_members
      USING member_balance, active_recurring_refs, group_balance_refs, authorized
      WHERE group_id = ${groupId}
        AND user_id = ${numericTargetId}
        AND member_balance.net_cents = 0
        AND active_recurring_refs.ref_count = 0
        AND group_balance_refs.ref_count = 0
        AND NOT EXISTS (SELECT 1 FROM unit_unsettled)
      RETURNING user_id
    ),
    t AS (
      SELECT CASE WHEN ${numericTargetId} = ${viewer} THEN 'left the group'
        ELSE 'removed ' || u.display_name || ' from the group' END AS action
      FROM users u
      WHERE u.id = ${numericTargetId}
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${viewer}, 'group.member_removed',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' ' || t.action,
        jsonb_build_object('actionText', t.action, 'removedUserId', ${numericTargetId}::bigint)
      FROM del, t
      RETURNING 1
    )
    SELECT
      (SELECT net_cents FROM member_balance) AS net_cents,
      (SELECT ref_count FROM active_recurring_refs) AS active_recurring_refs,
      (SELECT ref_count FROM group_balance_refs) AS group_balance_refs,
      (SELECT unit_name FROM unit_unsettled) AS unit_name,
      (SELECT reconcile FROM unit_unsettled) AS unit_reconcile,
      (SELECT net_cents FROM unit_unsettled) AS unit_net_cents,
      (SELECT owes_cents FROM unit_unsettled) AS unit_owes_cents,
      (SELECT owed_cents FROM unit_unsettled) AS unit_owed_cents,
      EXISTS (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${numericTargetId}) AS target_exists,
      (SELECT count(*) FROM del)::int AS removed`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (!Number.isInteger(targetId)) notFound();
  const result = rows[0] ?? {};
  if (!result.target_exists && Number(result.removed ?? 0) === 0) notFound("That person is not in this group");

  const isCreator = Number(group.created_by) === Number(user.id);
  const removingSelf = numericTargetId === Number(user.id);
  if (!removingSelf && !isCreator) forbidden("Only the group's creator can remove other members");
  if (removingSelf && isCreator) {
    badRequest("The group's creator can't leave — delete the group instead, or transfer it first");
  }

  if (Number(result.removed ?? 0) === 0 && Number(result.group_balance_refs ?? 0) > 0) {
    badRequest(
      removingSelf
        ? "Edit or delete group balances that include you before leaving"
        : "Edit or delete group balances that include this member before removing them"
    );
  }
  if (Number(result.removed ?? 0) === 0 && result.unit_name) {
    const amount = result.unit_reconcile
      ? formatUnitAmount(Math.abs(Number(result.unit_net_cents ?? 0)), String(result.unit_name))
      : Number(result.unit_owes_cents ?? 0) >= Number(result.unit_owed_cents ?? 0)
        ? formatUnitAmount(Number(result.unit_owes_cents ?? 0), String(result.unit_name))
        : formatUnitAmount(Number(result.unit_owed_cents ?? 0), String(result.unit_name));
    badRequest(
      removingSelf
        ? `Settle your ${result.unit_name} balance (${amount}) before leaving`
        : `That member still has an outstanding ${result.unit_name} balance (${amount}) — settle it up first`
    );
  }
  if (Number(result.removed ?? 0) === 0 && Number(result.net_cents ?? 0) !== 0) {
    badRequest(
      removingSelf
        ? "Settle up your balance in this group before leaving"
        : "That member still has an outstanding balance — settle it up first"
    );
  }
  if (Number(result.removed ?? 0) === 0 && Number(result.active_recurring_refs ?? 0) > 0) {
    badRequest(
      removingSelf
        ? "Stop or update recurring expenses that include you before leaving"
        : "Stop or update recurring expenses that include this member before removing them"
    );
  }
  if (Number(result.removed ?? 0) === 0) notFound("That person is not in this group");
  return NextResponse.json({ ok: true, left: removingSelf });
});
