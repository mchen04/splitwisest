import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest, forbidden } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { nudgeStatements } from "@/lib/nudges";

export const GET = privateHandler(async (req?: NextRequest) => {
  const { rows: [rows] } = await readSession((userId) => [sql`
    SELECT n.id, n.from_id, n.group_id, n.note, n.seen_at, n.created_at,
      u.display_name AS from_name, g.name AS group_name
    FROM nudges n
    JOIN users u ON u.id = n.from_id
    LEFT JOIN groups g ON g.id = n.group_id
    WHERE n.to_id = ${userId}
    ORDER BY n.id DESC LIMIT 50`]);
  return privateJson(req, {
    nudges: rows.map((n) => ({
      id: Number(n.id),
      fromId: Number(n.from_id),
      fromName: n.from_name,
      groupId: n.group_id ? Number(n.group_id) : null,
      groupName: n.group_name,
      note: n.note,
      seen: n.seen_at !== null,
      createdAt: n.created_at,
    })),
  });
});

const Body = z.object({
  toId: z.number().int().positive(),
  groupId: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(280).optional().default(""),
});

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    ...(parsed.success
      ? nudgeStatements(tx, viewer, parsed.data.toId, parsed.data.groupId ?? null, parsed.data.note)
      : []),
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!parsed.success) throw parsed.error;

  const { toId, groupId } = parsed.data;
  if (toId === Number(user.id)) badRequest("You can't nudge yourself");

  const id = rows[0] ? Number(rows[0].id) : null;
  if (id === null) forbidden(groupId ? "You can only nudge group members" : "You can only nudge friends");
  return NextResponse.json({ id });
});
