import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { AuthError, hashPassword, markSessionOwner, requireSessionToken, verifyPassword } from "@/lib/auth";
import { assertAuthRateLimitAttempts, authRateLimitStatements } from "@/lib/rate-limit";

const Body = z.object({
  currentPassword: z.string().min(1, "Current password is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters").max(200),
});

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, ipRows, accountRows, rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    ...authRateLimitStatements(tx, req, "password", sql`(${viewer})::text`, viewer),
    tx`SELECT password_hash FROM users WHERE id = ${viewer}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  assertAuthRateLimitAttempts(
    ipRows as Record<string, unknown>[],
    accountRows as Record<string, unknown>[],
  );

  const { currentPassword, newPassword } = Body.parse(await req.json());
  if (rows.length === 0 || !verifyPassword(currentPassword, rows[0].password_hash)) {
    badRequest("Current password is incorrect");
  }
  const passwordHash = hashPassword(newPassword);
  await sql.transaction((tx) => [
    tx`UPDATE users SET password_hash = ${passwordHash} WHERE id = ${viewer}`,
    tx`DELETE FROM sessions WHERE user_id = ${viewer} AND token <> ${token}`,
    tx`DELETE FROM auth_rate_limits WHERE scope = ${"password:account"} AND key = (${viewer})::text`,
  ]);
  return NextResponse.json({ ok: true });
});
