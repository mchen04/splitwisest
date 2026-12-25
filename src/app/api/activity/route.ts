import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest } from "next/server";
import { sql } from "@/lib/db";
import { intParam } from "@/lib/api";
import { activityActionText, activityPartyId } from "@/lib/activity";

export const GET = privateHandler(async (req: NextRequest) => {
  const q = req.nextUrl.searchParams;
  // Guard cursor/paging params so a malformed ?since=abc is ignored rather than
  // binding NaN into the id comparison (empty result / opaque 500).
  const since = intParam(q.get("since")) ?? 0;
  const limit = Math.min(Math.max(intParam(q.get("limit")) ?? 50, 1), 200);
  const offset = Math.max(intParam(q.get("offset")) ?? 0, 0);
  // Each ordered branch can contribute at most (offset + limit + 1) rows to the
  // top-(offset + limit + 1) union, bounding per-group and direct-actor scans.
  const branchLimit = Math.min(offset, Number.MAX_SAFE_INTEGER - limit - 1) + limit + 1;
  // Split the visibility OR into indexed UNION branches (activity_group_idx,
  // activity_direct_actor_idx, activity_visible_users_idx) driven from a
  // MATERIALIZED `me` CTE so Postgres avoids scanning `activity` sequentially.
  const { rows: [rows] } = await readSession((userId) => [sql`
    WITH me AS MATERIALIZED (
      SELECT v.id
      FROM (SELECT ${userId} AS id) v
      WHERE v.id IS NOT NULL
    ),
    matched_ids AS (
      SELECT la.id
      FROM me
      JOIN group_members gm ON gm.user_id = me.id
      CROSS JOIN LATERAL (
        SELECT a.id
        FROM activity a
        WHERE a.group_id = gm.group_id AND a.id > ${since}
        ORDER BY a.id DESC
        LIMIT ${branchLimit}
      ) la
      UNION
      SELECT la.id
      FROM me
      CROSS JOIN LATERAL (
        SELECT a.id
        FROM activity a
        WHERE a.group_id IS NULL AND a.actor_id = me.id AND a.id > ${since}
        ORDER BY a.id DESC
        LIMIT ${branchLimit}
      ) la
      UNION
      SELECT a.id
      FROM me
      JOIN activity a
        ON a.group_id IS NULL
       AND a.data->'visibleUserIds' ? me.id::text
       AND a.id > ${since}
    ),
    page_ids AS (
      SELECT id
      FROM matched_ids
      ORDER BY id DESC
      LIMIT ${limit + 1} OFFSET ${offset}
    )
    SELECT a.id, a.group_id, g.name AS group_name, a.actor_id, u.display_name AS actor_name,
      a.type, a.summary, a.data, a.created_at
    FROM page_ids p
    JOIN activity a ON a.id = p.id
    JOIN users u ON u.id = a.actor_id
    LEFT JOIN groups g ON g.id = a.group_id
    ORDER BY a.id DESC`]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return privateJson(req, {
    hasMore,
    activity: page.map((a) => {
      const data = a.data && typeof a.data === "object" ? a.data as Record<string, unknown> : {};
      return {
        id: Number(a.id),
        groupId: a.group_id ? Number(a.group_id) : null,
        groupName: a.group_name,
        actorId: Number(a.actor_id),
        actorName: a.actor_name,
        actionText: activityActionText({ summary: a.summary, actorName: a.actor_name, data: a.data }),
        type: a.type,
        summary: a.summary,
        payerId: activityPartyId(data.payerId),
        recipientId: activityPartyId(data.recipientId),
        createdAt: a.created_at,
      };
    }),
  });
});
