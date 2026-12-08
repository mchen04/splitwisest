import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { mapNotification } from "@/lib/notifications";

export const GET = handler(async (req: NextRequest) => {
  const { user, rows: [items, counts] } = await readSession((userId) => {
    const before = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional().parse(req.nextUrl.searchParams.get("before") ?? undefined);
    const unread = req.nextUrl.searchParams.get("unread") === "1";
    return [
      sql`SELECT n.*, a.actor_id, actor.display_name AS actor_name,
        CASE WHEN a.data->>'payerId' ~ '^[0-9]+$' THEN (a.data->>'payerId')::bigint END AS payer_id,
        payer.display_name AS payer_name,
        CASE WHEN a.data->>'recipientId' ~ '^[0-9]+$' THEN (a.data->>'recipientId')::bigint END AS recipient_id,
        recipient.display_name AS recipient_name,
        a.summary AS activity_summary, a.data AS activity_data, g.name AS activity_group_name,
        COALESCE(g.name, ng.name) AS notification_group_name
      FROM notifications n
      LEFT JOIN activity a ON n.event_key ~ '^activity:[0-9]+$' AND n.type = 'settlement.recorded'
        AND a.id = CASE WHEN n.event_key ~ '^activity:[0-9]+$' THEN substring(n.event_key from 10)::bigint END
      LEFT JOIN users actor ON actor.id = a.actor_id
      LEFT JOIN users payer ON payer.id = CASE WHEN a.data->>'payerId' ~ '^[0-9]+$' THEN (a.data->>'payerId')::bigint END
      LEFT JOIN users recipient ON recipient.id = CASE WHEN a.data->>'recipientId' ~ '^[0-9]+$' THEN (a.data->>'recipientId')::bigint END
      LEFT JOIN groups g ON g.id = a.group_id
      LEFT JOIN groups ng ON ng.id = n.group_id
      WHERE n.user_id = ${userId} AND notification_visible(n)
      AND (${before ?? null}::bigint IS NULL OR n.id < ${before ?? null})
      AND (NOT ${unread} OR n.read_at IS NULL) ORDER BY n.id DESC LIMIT 51`,
      sql`SELECT count(*)::int AS unread FROM notifications n
      WHERE user_id = ${userId} AND read_at IS NULL AND notification_visible(n)`,
    ];
  });
  return NextResponse.json({ notifications: items.slice(0, 50).map((row) => mapNotification(row, user.id)),
    unreadCount: counts[0].unread, nextBefore: items.length > 50 ? Number(items[49].id) : null },
    { headers: { "Cache-Control": "private, no-store" } });
});

const ReadBody = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  throughId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), read: z.boolean() })
  .refine((v) => Boolean(v.id) !== Boolean(v.throughId) && (!v.throughId || v.read), "Choose one notification or mark earlier notifications read");

export const PATCH = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = ReadBody.safeParse(await req.json().catch(() => null));
  const body: { id?: number; throughId?: number; read: boolean } =
    parsed.success ? parsed.data : { read: false };
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , counts] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`UPDATE notifications n SET read_at = CASE WHEN ${body.read} THEN now() ELSE NULL END
      WHERE user_id = ${viewer} AND notification_visible(n) AND ${parsed.success}::boolean
        AND (id = ${body.id ?? null} OR (${body.throughId ?? null}::bigint IS NOT NULL AND id <= ${body.throughId ?? null}))`,
    tx`SELECT count(*)::int AS unread FROM notifications n
      WHERE user_id = ${viewer} AND read_at IS NULL AND notification_visible(n)`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!parsed.success) throw parsed.error;
  return NextResponse.json({ ok: true, unreadCount: Number(counts?.[0]?.unread ?? 0) });
});
