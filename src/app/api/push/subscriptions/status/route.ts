import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = z.object({ endpoint: z.string().max(2048) }).safeParse(await req.json().catch(() => null));
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const endpoint = parsed.success ? parsed.data.endpoint : "";
  const [users, rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT s.id FROM push_subscriptions s
      JOIN sessions sess ON sess.token = s.session_token AND sess.expires_at > now()
      WHERE ${parsed.success}::boolean
        AND s.user_id = ${viewer} AND sess.user_id = ${viewer} AND s.endpoint = ${endpoint}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!parsed.success) throw parsed.error;
  return NextResponse.json({ id: rows[0] ? Number(rows[0].id) : null });
});
