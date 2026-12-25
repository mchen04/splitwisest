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
  if (!parsed.success) {
    // Check auth before surfacing 400 so invalid sessions always get 401 first.
    const users = await sql`
      SELECT s.user_id AS id
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL`;
    if (!users[0]) throw new AuthError();
    await markSessionOwner(Number(users[0].id));
    throw parsed.error;
  }

  const { scope, lastId } = parsed.data;
  const match = /^msg:(group|dm):(\d+)$/.exec(scope);
  const kind = match?.[1] ?? null;
  const targetId = match ? Number(match[2]) : 0;

  // Compute clamped `max_id` once in a MATERIALIZED CTE so auth, clamping,
  // `read_state` upsert, and unread-notification updates share one round trip
  // without repeating full-table scans.
  const rows = kind === "group"
    ? await sql`
      WITH me AS MATERIALIZED (
        SELECT s.user_id AS id
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL
      ),
      access AS MATERIALIZED (
        SELECT
          me.id AS viewer_id,
          EXISTS (
            SELECT 1 FROM group_members gm
            WHERE gm.group_id = ${targetId}::bigint AND gm.user_id = me.id
          ) AS allowed
        FROM me
      ),
      bounds AS MATERIALIZED (
        SELECT
          a.viewer_id,
          m.max_id,
          LEAST(${lastId}::bigint, m.max_id) AS clamped_last_id
        FROM access a
        CROSS JOIN LATERAL (
          SELECT COALESCE((
            SELECT msg.id
            FROM messages msg
            WHERE msg.group_id = ${targetId}::bigint
              AND (SELECT m2.channel = 'group' FROM messages m2 WHERE m2.id = msg.id)
            ORDER BY msg.id DESC
            LIMIT 1
          ), 0) AS max_id
        ) m
        WHERE a.allowed
      ),
      upserted AS (
        INSERT INTO read_state (user_id, scope, last_id, updated_at)
        SELECT b.viewer_id, ${scope}, b.clamped_last_id, now()
        FROM bounds b
        ON CONFLICT (user_id, scope) DO UPDATE
          SET last_id = LEAST(GREATEST(read_state.last_id, EXCLUDED.last_id), (SELECT max_id FROM bounds)),
              updated_at = now()
      ),
      marked AS (
        UPDATE notifications n
        SET read_at = COALESCE(n.read_at, now())
        FROM bounds b
        WHERE n.user_id = b.viewer_id
          AND n.read_at IS NULL
          AND n.category = 'messages'
          AND n.group_id = ${targetId}::bigint
          AND (CASE WHEN n.category = 'messages' THEN split_part(n.event_key, ':', 2)::bigint END) <= b.clamped_last_id
      )
      SELECT viewer_id, allowed FROM access`
    : kind === "dm"
      ? await sql`
        WITH me AS MATERIALIZED (
          SELECT s.user_id AS id
          FROM sessions s
          JOIN users u ON u.id = s.user_id
          WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL
        ),
        access AS MATERIALIZED (
          SELECT
            me.id AS viewer_id,
            EXISTS (
              SELECT 1 FROM friendships f
              WHERE f.user_a = LEAST(me.id, ${targetId}::bigint)
                AND f.user_b = GREATEST(me.id, ${targetId}::bigint)
            ) AS allowed
          FROM me
        ),
        bounds AS MATERIALIZED (
          SELECT
            a.viewer_id,
            m.max_id,
            LEAST(${lastId}::bigint, m.max_id) AS clamped_last_id
          FROM access a
          CROSS JOIN LATERAL (
            SELECT COALESCE((
              SELECT msg.id
              FROM messages msg
              WHERE msg.channel = 'dm'
                AND msg.dm_a = LEAST(a.viewer_id, ${targetId}::bigint)
                AND msg.dm_b = GREATEST(a.viewer_id, ${targetId}::bigint)
              ORDER BY msg.id DESC
              LIMIT 1
            ), 0) AS max_id
          ) m
          WHERE a.allowed
        ),
        upserted AS (
          INSERT INTO read_state (user_id, scope, last_id, updated_at)
          SELECT b.viewer_id, ${scope}, b.clamped_last_id, now()
          FROM bounds b
          ON CONFLICT (user_id, scope) DO UPDATE
            SET last_id = LEAST(GREATEST(read_state.last_id, EXCLUDED.last_id), (SELECT max_id FROM bounds)),
                updated_at = now()
        ),
        marked AS (
          UPDATE notifications n
          SET read_at = COALESCE(n.read_at, now())
          FROM bounds b
          WHERE n.user_id = b.viewer_id
            AND n.read_at IS NULL
            AND n.category = 'messages'
            AND n.peer_id = ${targetId}::bigint
            AND (CASE WHEN n.category = 'messages' THEN split_part(n.event_key, ':', 2)::bigint END) <= b.clamped_last_id
        )
        SELECT viewer_id, allowed FROM access`
      : await sql`
        WITH me AS MATERIALIZED (
          SELECT s.user_id AS id
          FROM sessions s
          JOIN users u ON u.id = s.user_id
          WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL
        ),
        bounds AS MATERIALIZED (
          SELECT
            me.id AS viewer_id,
            GREATEST(
              COALESCE((
                SELECT MAX(la.id)
                FROM group_members gm
                CROSS JOIN LATERAL (
                  SELECT a.id
                  FROM activity a
                  WHERE a.group_id = gm.group_id
                  ORDER BY a.id DESC
                  LIMIT 1
                ) la
                WHERE gm.user_id = me.id
              ), 0),
              COALESCE((
                SELECT a.id
                FROM activity a
                WHERE a.group_id IS NULL AND a.actor_id = me.id
                ORDER BY a.id DESC
                LIMIT 1
              ), 0),
              COALESCE((
                SELECT MAX(a.id)
                FROM me m
                JOIN activity a
                  ON a.group_id IS NULL
                 AND a.data->'visibleUserIds' ? m.id::text
              ), 0)
            ) AS max_id
          FROM me
        ),
        upserted AS (
          INSERT INTO read_state (user_id, scope, last_id, updated_at)
          SELECT b.viewer_id, ${scope}, LEAST(${lastId}::bigint, b.max_id), now()
          FROM bounds b
          ON CONFLICT (user_id, scope) DO UPDATE
            SET last_id = LEAST(GREATEST(read_state.last_id, EXCLUDED.last_id), (SELECT max_id FROM bounds)),
                updated_at = now()
        )
        SELECT viewer_id, TRUE AS allowed FROM bounds`;

  const r = rows[0];
  if (!r || r.viewer_id === null) throw new AuthError();
  await markSessionOwner(Number(r.viewer_id));
  if (!r.allowed) forbidden("Not allowed");
  return NextResponse.json({ ok: true });
});
