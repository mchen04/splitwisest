import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest } from "next/server";
import { sql } from "@/lib/db";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";

// Lightweight polling cursor: returns the max activity and message ids visible
// to this user, plus unread counts derived from per-user read_state markers.
// Clients poll this and refetch the affected views when a cursor advances.
export const GET = privateHandler(async (req?: NextRequest) => {
  const token = await requireSessionToken();
  // One round-trip: `me`, `my_groups`, `my_friends`, and `cur` are MATERIALIZED
  // so membership/session lookups run once, invalid tokens short-circuit via
  // `FROM me` without scanning activity/messages, `activity_visible_users_idx`
  // stays an indexed GIN join from `me`, `cur.act`/`cur.msg` use GREATEST over
  // indexed per-group/direct/GIN branches instead of an unindexed OR, and
  // `chans` probes each channel's newest unread message via LATERAL LIMIT 1.
  const rows = await sql`
    WITH me AS MATERIALIZED (
      SELECT s.user_id AS id
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL
    ),
    my_groups AS MATERIALIZED (
      SELECT gm.group_id
      FROM me
      JOIN group_members gm ON gm.user_id = me.id
    ),
    my_friends AS MATERIALIZED (
      SELECT f.user_a AS dm_a, f.user_b AS dm_b, f.user_b AS friend_id
      FROM me
      JOIN friendships f ON f.user_a = me.id
      UNION ALL
      SELECT f.user_a AS dm_a, f.user_b AS dm_b, f.user_a AS friend_id
      FROM me
      JOIN friendships f ON f.user_b = me.id
    ),
    chans AS (
      SELECT 'msg:group:' || g.group_id AS scope, lm.id AS maxid
      FROM me
      CROSS JOIN my_groups g
      CROSS JOIN LATERAL (
        -- Probe (group_id, id) via Index Only Scan Backward on messages_group_idx
        -- and check channel/sender via PK lookup; putting heap columns directly on
        -- the outer scan lets Postgres pick messages_pkey backward and scan empty groups.
        SELECT m.id
        FROM messages m
        WHERE m.group_id = g.group_id
          AND (SELECT m2.channel = 'group' AND m2.sender_id <> me.id FROM messages m2 WHERE m2.id = m.id)
        ORDER BY m.id DESC
        LIMIT 1
      ) lm
      UNION ALL
      SELECT 'msg:dm:' || mf.friend_id AS scope, lm.id AS maxid
      FROM me
      CROSS JOIN my_friends mf
      CROSS JOIN LATERAL (
        SELECT m.id
        FROM messages m
        WHERE m.channel = 'dm' AND m.dm_a = mf.dm_a AND m.dm_b = mf.dm_b AND m.sender_id <> me.id
        ORDER BY m.id DESC
        LIMIT 1
      ) lm
    ),
    cur AS MATERIALIZED (
      SELECT
        me.id AS viewer_id,
        GREATEST(
          COALESCE((
            SELECT MAX(la.id)
            FROM my_groups g
            CROSS JOIN LATERAL (
              SELECT a.id
              FROM activity a
              WHERE a.group_id = g.group_id
                AND (SELECT a2.type FROM activity a2 WHERE a2.id = a.id) NOT IN ('user.joined', 'friend.added', 'group.created', 'group.joined')
              ORDER BY a.id DESC
              LIMIT 1
            ) la
          ), 0),
          COALESCE((
            SELECT a.id
            FROM activity a
            WHERE a.group_id IS NULL
              AND a.actor_id = me.id
              AND (SELECT a2.type FROM activity a2 WHERE a2.id = a.id) NOT IN ('user.joined', 'friend.added', 'group.created', 'group.joined')
            ORDER BY a.id DESC
            LIMIT 1
          ), 0),
          COALESCE((
            SELECT MAX(a.id)
            FROM me m
            JOIN activity a
              ON a.group_id IS NULL
             AND a.data->'visibleUserIds' ? m.id::text
            WHERE a.type NOT IN ('user.joined', 'friend.added', 'group.created', 'group.joined')
          ), 0)
        ) AS act,
        GREATEST(
          COALESCE((
            SELECT MAX(lm.id)
            FROM my_groups g
            CROSS JOIN LATERAL (
              SELECT m.id
              FROM messages m
              WHERE m.group_id = g.group_id
              ORDER BY m.id DESC
              LIMIT 1
            ) lm
          ), 0),
          COALESCE((
            SELECT MAX(lm.id)
            FROM my_friends mf
            CROSS JOIN LATERAL (
              SELECT m.id
              FROM messages m
              WHERE m.channel = 'dm' AND m.dm_a = mf.dm_a AND m.dm_b = mf.dm_b
              ORDER BY m.id DESC
              LIMIT 1
            ) lm
          ), 0)
        ) AS msg,
        COALESCE((
          SELECT n.id
          FROM nudges n
          WHERE n.to_id = me.id AND n.seen_at IS NULL
          ORDER BY n.id DESC
          LIMIT 1
        ), 0) AS nudge,
        COALESCE((
          SELECT fr.id
          FROM friend_requests fr
          WHERE fr.to_id = me.id
          ORDER BY fr.id DESC
          LIMIT 1
        ), 0) AS req
      FROM me
    )
    SELECT cur.viewer_id, cur.act, cur.msg, cur.nudge, cur.req,
      COALESCE((
        SELECT n.id
        FROM notifications n
        WHERE n.user_id = cur.viewer_id
          AND (SELECT notification_visible(n2) FROM notifications n2 WHERE n2.id = n.id)
        ORDER BY n.id DESC
        LIMIT 1
      ), 0) AS notification_cursor,
      (SELECT count(*)::int FROM notifications n WHERE n.user_id = cur.viewer_id AND n.read_at IS NULL AND notification_visible(n)) AS unread_notifications,
      (SELECT COUNT(*) FROM chans c
        LEFT JOIN read_state r ON r.user_id = cur.viewer_id AND r.scope = c.scope
        WHERE c.maxid > COALESCE(r.last_id, 0))::int AS unread_messages,
      (CASE WHEN cur.act >
        COALESCE((SELECT last_id FROM read_state WHERE user_id = cur.viewer_id AND scope = 'activity'), 0)
        THEN 1 ELSE 0 END) AS unread_activity,
      (SELECT COUNT(*) FROM nudges WHERE to_id = cur.viewer_id AND seen_at IS NULL)::int AS unread_nudges,
      (SELECT COUNT(*) FROM friend_requests WHERE to_id = cur.viewer_id)::int AS unread_requests
    FROM cur`;
  const r = rows[0];
  if (!r || r.viewer_id === null) throw new AuthError();
  await markSessionOwner(Number(r.viewer_id));

  return privateJson(req, {
    activityCursor: Number(r.act),
    messageCursor: Number(r.msg),
    nudgeCursor: Number(r.nudge),
    requestCursor: Number(r.req),
    notificationCursor: Number(r.notification_cursor),
    unread: {
      messages: Number(r.unread_messages),
      activity: Number(r.unread_activity),
      nudges: Number(r.unread_nudges),
      requests: Number(r.unread_requests),
      balances: Number(r.unread_nudges) + Number(r.unread_requests),
      notifications: Number(r.unread_notifications),
    },
  });
});
