import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { handler } from "@/lib/api";
import {
  AuthError,
  hashRecoveryCode,
  markSessionOwner,
  newRecoveryCode,
  requireSessionToken,
} from "@/lib/auth";
import { assertAuthRateLimitAttempts, authRateLimitStatements } from "@/lib/rate-limit";

const CODE_COUNT = 8;

export const GET = privateHandler(async (req?: NextRequest) => {
  const { rows: [rows] } = await readSession((userId) => [sql`SELECT COUNT(*)::int AS n FROM recovery_codes WHERE user_id = ${userId} AND used_at IS NULL`]);
  return privateJson(req, { remaining: rows[0].n });
});

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, ipRows, accountRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    ...authRateLimitStatements(tx, req, "recovery", sql`(${viewer})::text`, viewer),
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  assertAuthRateLimitAttempts(
    ipRows as Record<string, unknown>[],
    accountRows as Record<string, unknown>[],
  );

  const codes = Array.from({ length: CODE_COUNT }, () => newRecoveryCode());
  const rows = codes.map((code) => ({ code_hash: hashRecoveryCode(code) }));
  await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${viewer}::int)`,
    tx`DELETE FROM recovery_codes WHERE user_id = ${viewer}`,
    tx`
      INSERT INTO recovery_codes (user_id, code_hash)
      SELECT ${viewer}, x.code_hash
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(code_hash text)`,
  ]);
  return NextResponse.json({ codes });
});
