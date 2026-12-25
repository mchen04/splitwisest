import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import {
  getSessionToken,
  hashPassword,
  matchingRecoveryCodeId,
  newToken,
  setSessionCookie,
} from "@/lib/auth";
import {
  assertAuthRateLimitAttempts,
  authRateLimitStatements,
} from "@/lib/rate-limit";

const Body = z.object({
  username: z.string().trim().min(1, "Username is required"),
  code: z.string().trim().min(1, "Recovery code is required"),
  newPassword: z.string().min(8, "Password must be at least 8 characters").max(200),
});

export const POST = handler(async (req: NextRequest) => {
  const { username, code, newPassword } = Body.parse(await req.json());
  const [ipRows, accountRows, users, codes] = await sql.transaction((tx) => [
    ...authRateLimitStatements(tx, req, "recover", username),
    tx`SELECT id FROM users WHERE lower(username) = lower(${username}) AND deleted_at IS NULL`,
    tx`
      SELECT rc.id, rc.code_hash FROM recovery_codes rc
      WHERE rc.user_id = (
        SELECT id FROM users WHERE lower(username) = lower(${username}) AND deleted_at IS NULL
      )
        AND rc.used_at IS NULL`,
  ]);
  assertAuthRateLimitAttempts(
    ipRows as Record<string, unknown>[],
    accountRows as Record<string, unknown>[],
  );
  const userId = users.length > 0 ? Number(users[0].id) : null;

  const matchId = matchingRecoveryCodeId(
    code,
    codes.map((c) => ({ id: Number(c.id), codeHash: c.code_hash as string })),
  );
  if (!userId || !matchId) badRequest("Invalid username or recovery code");

  const passwordHash = hashPassword(newPassword);
  const token = newToken();
  const previousToken = await getSessionToken();
  const accountKey = username.trim().toLowerCase() || "unknown";
  // Single statement keeps code consumption, password reset, prior browser session
  // revocation (cascading push_subscriptions), and new session creation atomic.
  const reset = await sql`
    WITH consumed AS (
      UPDATE recovery_codes SET used_at = now()
      WHERE id = ${matchId} AND user_id = ${userId} AND used_at IS NULL
        AND EXISTS (SELECT 1 FROM users WHERE id = ${userId} AND deleted_at IS NULL)
      RETURNING user_id
    ),
    reset_user AS (
      UPDATE users SET password_hash = ${passwordHash}
      WHERE id = (SELECT user_id FROM consumed) AND deleted_at IS NULL
      RETURNING id
    ),
    deleted_sessions AS (
      DELETE FROM sessions
      WHERE EXISTS (SELECT 1 FROM reset_user)
        AND (
          user_id = (SELECT id FROM reset_user)
          OR (${previousToken}::text IS NOT NULL AND token = ${previousToken}::text)
        )
    ),
    cleared_rate_limit AS (
      DELETE FROM auth_rate_limits
      WHERE scope = ${"recover:account"} AND key = ${accountKey}
        AND EXISTS (SELECT 1 FROM reset_user)
    ),
    created_session AS (
      INSERT INTO sessions (token, user_id, expires_at)
      SELECT ${token}, id, now() + ${"30 days"}::interval FROM reset_user
      RETURNING token
    )
    SELECT id, (SELECT token FROM created_session) AS token FROM reset_user`;
  if (reset.length === 0) badRequest("Invalid username or recovery code");

  await setSessionCookie(token, userId);
  return NextResponse.json({ ok: true });
});
