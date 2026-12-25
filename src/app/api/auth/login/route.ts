import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { newToken, setSessionCookie, verifyPasswordForLogin } from "@/lib/auth";
import { clientIp } from "@/lib/rate-limit";

const Body = z.object({
  username: z.string().trim().min(1, "Username is required"),
  password: z.string().min(1, "Password is required"),
});

export const POST = handler(async (req: NextRequest) => {
  const { username, password } = Body.parse(await req.json());
  const ipKey = clientIp(req);
  const normalizedAccount = username.trim().toLowerCase() || "unknown";
  const limiter = (scope: string, key: string) => sql`
    INSERT INTO auth_rate_limits (scope, key, window_start, attempts)
    VALUES (${scope}, ${key}, now(), 1)
    ON CONFLICT (scope, key) DO UPDATE SET
      window_start = CASE
        WHEN auth_rate_limits.window_start < now() - ${"900 seconds"}::interval THEN now()
        ELSE auth_rate_limits.window_start
      END,
      attempts = CASE
        WHEN auth_rate_limits.window_start < now() - ${"900 seconds"}::interval THEN 1
        ELSE auth_rate_limits.attempts + 1
      END
    RETURNING attempts`;
  const [ipRows, accountRows, rows] = await sql.transaction((tx) => [
    tx`${limiter("login:ip", ipKey)}`,
    tx`${limiter("login:account", normalizedAccount)}`,
    tx`SELECT id, password_hash FROM users WHERE lower(username) = lower(${username}) AND deleted_at IS NULL`,
  ]);
  if (Number(ipRows[0]?.attempts ?? 0) > 120 || Number(accountRows[0]?.attempts ?? 0) > 8) {
    badRequest("Too many attempts. Try again later.");
  }
  const ok = verifyPasswordForLogin(password, rows[0]?.password_hash);
  if (!ok) badRequest("Incorrect username or password");
  const userId = Number(rows[0].id);
  const token = newToken();
  const { cookies } = await import("next/headers");
  const oldToken = (await cookies()).get("sw_session")?.value;
  const hasOldToken = typeof oldToken === "string" && oldToken.length === 64 && /^[a-f0-9]+$/.test(oldToken);
  await sql.transaction((tx) => [
    tx`DELETE FROM auth_rate_limits
      WHERE scope = 'login:account' AND key = ${normalizedAccount}`,
    hasOldToken ? tx`DELETE FROM sessions WHERE token = ${oldToken}` : tx`SELECT 1`,
    tx`INSERT INTO sessions (token, user_id, expires_at)
      VALUES (${token}, ${userId}, now() + ${"30 days"}::interval)`,
  ]);
  await setSessionCookie(token, userId);
  return NextResponse.json({ ok: true });
});
