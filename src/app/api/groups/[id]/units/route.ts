import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { normalizeUnitName, unitNameError } from "@/lib/units";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({ name: z.string().trim().min(1, "Unit name is required").max(40) });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const rawId = (await params).id;
  const parsedGroupId = Number(rawId);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const name = parsed.success ? normalizeUnitName(parsed.data.name) : "";
  const nameError = parsed.success ? unitNameError(name) : null;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groups, , units] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH ins AS (
      INSERT INTO group_units (group_id, name, created_by)
      SELECT ${groupId}, ${name}, ${viewer}
      WHERE ${parsed.success && !nameError}::boolean
        AND ${viewer} IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${viewer}
        )
      ON CONFLICT (group_id, lower(btrim(name))) DO UPDATE SET name = group_units.name
      RETURNING id, name, (xmax = 0) AS inserted
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${viewer}, 'group_unit.added',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' added the unit ' || ins.name,
        jsonb_build_object('actionText', 'added the unit ' || ins.name)
      FROM ins
      WHERE ins.inserted
      RETURNING 1
    )
    SELECT id, name FROM ins`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (!parsed.success) throw parsed.error;
  if (nameError) badRequest(nameError);
  return NextResponse.json({ id: Number(units[0].id), name: units[0].name as string });
});
