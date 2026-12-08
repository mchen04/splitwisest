import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { notificationSettingsPayload } from "@/lib/notifications";
import { NOTIFICATION_CATEGORIES } from "@/lib/notification-types";

export const GET = handler(async () => {
  const { user, rows: [prefs, devices] } = await readSession((userId) => [
    sql`SELECT push_enabled, categories FROM notification_preferences WHERE user_id = ${userId}`,
    sql`SELECT s.id, s.label, s.updated_at FROM push_subscriptions s
      JOIN sessions sess ON sess.token = s.session_token AND sess.expires_at > now()
      WHERE s.user_id = ${userId} ORDER BY s.updated_at DESC`,
  ]);
  return NextResponse.json(notificationSettingsPayload(user.id, prefs, devices),
    { headers: { "Cache-Control": "private, no-store" } });
});

const Body = z.object({ pushEnabled: z.boolean().optional(),
  categories: z.partialRecord(z.enum(Object.keys(NOTIFICATION_CATEGORIES) as [keyof typeof NOTIFICATION_CATEGORIES, ...Array<keyof typeof NOTIFICATION_CATEGORIES>]), z.boolean()).optional(),
}).strict();

export const PATCH = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const pushEnabled = parsed.success ? parsed.data.pushEnabled ?? null : null;
  const categories = JSON.stringify(parsed.success ? parsed.data.categories ?? {} : {});
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , prefs, devices] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`INSERT INTO notification_preferences(user_id, push_enabled, categories)
      SELECT ${viewer}, ${pushEnabled ?? true}::boolean, ${categories}::jsonb
      WHERE ${viewer} IS NOT NULL AND ${parsed.success}::boolean
      ON CONFLICT(user_id) DO UPDATE SET
        push_enabled = COALESCE(${pushEnabled}::boolean, notification_preferences.push_enabled),
        categories = notification_preferences.categories || ${categories}::jsonb,
        updated_at = now()`,
    tx`SELECT push_enabled, categories FROM notification_preferences WHERE user_id = ${viewer}`,
    tx`SELECT s.id, s.label, s.updated_at FROM push_subscriptions s
      JOIN sessions sess ON sess.token = s.session_token AND sess.expires_at > now()
      WHERE s.user_id = ${viewer} ORDER BY s.updated_at DESC`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!parsed.success) throw parsed.error;
  return NextResponse.json(notificationSettingsPayload(Number(user.id), prefs, devices));
});
