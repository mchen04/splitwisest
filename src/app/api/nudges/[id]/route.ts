import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";

type Ctx = { params: Promise<{ id: string }> };

export const DELETE = handler(async (_req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const id = Number((await params).id);
  const numericId = Number.isInteger(id) ? id : -1;
  const [users] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`UPDATE nudges SET seen_at = now()
      WHERE id = ${numericId} AND to_id = ${viewer} AND seen_at IS NULL`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(id)) notFound();
  return NextResponse.json({ ok: true });
});
