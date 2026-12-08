import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { forbidden, handler } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";

// Mark a scope read up to `lastId`. Scopes: 'activity', 'msg:group:<id>',
// 'msg:dm:<friendId>'. The marker only ever moves forward.
const Body = z.object({
  scope: z.string().trim().regex(/^(activity|msg:(group|dm):\d+)$/, "Invalid scope"),
  lastId: z.number().int().nonnegative(),
});

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const scope = parsed.success ? parsed.data.scope : "activity";
  const lastId = parsed.success ? parsed.data.lastId : 0;
  const valid = parsed.success;
  const match = /^msg:(group|dm):(\d+)$/.exec(scope);
  const kind = match?.[1] ?? null;
  const targetId = match ? Number(match[2]) : 0;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const allowed = kind === "group"
    ? sql`EXISTS (SELECT 1 FROM group_members WHERE group_id = ${targetId} AND user_id = ${viewer})`
    : kind === "dm"
      ? sql`EXISTS (SELECT 1 FROM friendships
          WHERE user_a = LEAST(${viewer}, ${targetId}::bigint)
            AND user_b = GREATEST(${viewer}, ${targetId}::bigint))`
      : sql`TRUE`;
  const maxId = kind === "group"
    ? sql`COALESCE((SELECT MAX(m.id) FROM messages m
        WHERE m.channel = 'group' AND m.group_id = ${targetId}), 0)`
    : kind === "dm"
      ? sql`COALESCE((SELECT MAX(m.id) FROM messages m
          WHERE m.channel = 'dm'
            AND m.dm_a = LEAST(${viewer}, ${targetId}::bigint)
            AND m.dm_b = GREATEST(${viewer}, ${targetId}::bigint)), 0)`
      : sql`COALESCE((SELECT MAX(a.id) FROM activity a
          WHERE a.group_id IN (SELECT group_id FROM group_members WHERE user_id = ${viewer})
             OR (a.group_id IS NULL AND a.actor_id = ${viewer})
             OR (a.group_id IS NULL AND a.data->'visibleUserIds' ? (${viewer})::text)), 0)`;
  const [users, cursors] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT ${allowed} AS allowed, ${maxId} AS max_id`,
    tx`INSERT INTO read_state (user_id, scope, last_id, updated_at)
      SELECT ${viewer}, ${scope}, LEAST(${lastId}, ${maxId}), now()
      WHERE ${valid} AND ${allowed} AND ${viewer} IS NOT NULL
      ON CONFLICT (user_id, scope) DO UPDATE
        SET last_id = LEAST(GREATEST(read_state.last_id, EXCLUDED.last_id), ${maxId}), updated_at = now()`,
    tx`UPDATE notifications SET read_at = COALESCE(read_at, now())
      WHERE user_id = ${viewer} AND category = 'messages' AND ${valid} AND ${allowed}
        AND ${viewer} IS NOT NULL
        AND ((${kind === "group"} AND group_id = ${targetId})
          OR (${kind === "dm"} AND peer_id = ${targetId}))
        AND split_part(event_key, ':', 2)::bigint <= LEAST(${lastId}, ${maxId})`,
  ]);
  if (!users[0]) throw new AuthError();
  await markSessionOwner(Number(users[0].id));
  if (!parsed.success) throw parsed.error;
  if (!cursors[0]?.allowed) forbidden("Not allowed");
  return NextResponse.json({ ok: true });
});
