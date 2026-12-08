import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { isUniqueViolation } from "@/lib/group-units";
import { normalizeUnitName, unitNameError } from "@/lib/units";

type Ctx = { params: Promise<{ id: string; unitId: string }> };

const Body = z.object({ name: z.string().trim().min(1, "Unit name is required").max(40) });

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const { id, unitId: rawUnitId } = await params;
  const parsedGroupId = Number(id);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const unitId = Number(rawUnitId);
  const numericUnitId = Number.isInteger(unitId) ? unitId : -1;
  const name = parsed.success ? normalizeUnitName(parsed.data.name) : "";
  const nameError = parsed.success ? unitNameError(name) : null;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  try {
    const [users, groups, , rows] = await sql.transaction((tx) => [
      tx`SELECT u.id, u.username, u.display_name, u.invite_code
        FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
        EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
        FROM groups g WHERE g.id = ${groupId}`,
      tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
      tx`
      WITH prev AS (
        SELECT name FROM group_units WHERE id = ${numericUnitId} AND group_id = ${groupId}
      ),
      upd AS (
        UPDATE group_units SET name = ${name}
        WHERE id = ${numericUnitId} AND group_id = ${groupId}
          AND ${parsed.success && !nameError}::boolean
          AND EXISTS (
            SELECT 1 FROM group_members
            WHERE group_id = ${groupId} AND user_id = ${viewer}
          )
        RETURNING id, name
      ),
      a AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT ${groupId}, ${viewer}, 'group_unit.renamed',
          (SELECT display_name FROM users WHERE id = ${viewer})
            || ' renamed the unit ' || prev.name || ' to ' || ${name},
          jsonb_build_object('actionText', 'renamed the unit ' || prev.name || ' to ' || ${name})
        FROM prev, upd
        RETURNING 1
      )
      SELECT id, name FROM upd`,
    ]);
    const user = users[0];
    if (!user) throw new AuthError();
    await markSessionOwner(Number(user.id));
    if (!Number.isInteger(parsedGroupId)) notFound();
    if (!Number.isInteger(unitId)) notFound();
    const group = groups[0];
    if (!group) notFound();
    if (!group.is_member) forbidden("You are not a member of this group");
    if (!parsed.success) throw parsed.error;
    if (nameError) badRequest(nameError);
    if (rows.length === 0) notFound("Unit not found");
    return NextResponse.json({ id: Number(rows[0].id), name: rows[0].name as string });
  } catch (e) {
    if (isUniqueViolation(e)) badRequest("A unit with that name already exists");
    throw e;
  }
});

export const DELETE = handler(async (_req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const { id, unitId: rawUnitId } = await params;
  const parsedGroupId = Number(id);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const unitId = Number(rawUnitId);
  const numericUnitId = Number.isInteger(unitId) ? unitId : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groups, rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`
    WITH usage AS (
      SELECT
        (SELECT count(*) FROM expenses WHERE group_id = ${groupId} AND unit_id = ${numericUnitId}) AS expense_count,
        (SELECT count(*) FROM settlements WHERE group_id = ${groupId} AND unit_id = ${numericUnitId}) AS settlement_count,
        (SELECT count(*) FROM recurring_expenses WHERE group_id = ${groupId} AND unit_id = ${numericUnitId}) AS recurring_count
    ),
    del AS (
      DELETE FROM group_units
      WHERE id = ${numericUnitId} AND group_id = ${groupId}
        AND (SELECT expense_count + settlement_count + recurring_count FROM usage) = 0
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${viewer}
        )
      RETURNING id, name, created_by
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${viewer}, 'group_unit.deleted',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' deleted the unit ' || del.name,
        jsonb_build_object('actionText', 'deleted the unit ' || del.name)
      FROM del
      RETURNING 1
    )
    SELECT
      (SELECT expense_count + settlement_count + recurring_count FROM usage) AS used,
      EXISTS (SELECT 1 FROM del) AS deleted`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  if (!Number.isInteger(unitId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (Number(rows[0]?.used ?? 0) > 0) {
    badRequest("This unit is still used by expenses, payments, or recurring expenses. Remove those first.");
  }
  if (!rows[0]?.deleted) notFound("Unit not found");
  return NextResponse.json({ ok: true });
});
