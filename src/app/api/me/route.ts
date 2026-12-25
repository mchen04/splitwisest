import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken, requireUser } from "@/lib/auth";

export const GET = privateHandler(async (req?: NextRequest) => {
  const user = await requireUser();
  return privateJson(req, { user });
});

const PatchBody = z.object({
  displayName: z.string().trim().min(1, "Display name is required").max(50),
  username: z
    .string()
    .trim()
    .min(3, "Username must be at least 3 characters")
    .max(30, "Username must be at most 30 characters")
    .regex(/^[a-z0-9_]+$/i, "Username can only contain letters, numbers, and underscores"),
});

const USERNAME_UNIQUE_CONSTRAINTS = new Set([
  "users_username_key",
  "users_lower_username_idx",
]);

function isUsernameUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const pgErr = err as { code?: unknown; constraint?: unknown };
  if ("code" in pgErr && pgErr.code !== undefined) {
    if (pgErr.code !== "23505") return false;
  } else if (!/duplicate key/i.test(err.message)) {
    return false;
  }
  if (typeof pgErr.constraint === "string" && pgErr.constraint.length > 0) {
    return USERNAME_UNIQUE_CONSTRAINTS.has(pgErr.constraint);
  }
  // Neon HTTP proxy responses may omit the structured constraint field and only include it in the message.
  const match = err.message.match(/unique constraint "([^"]+)"/i);
  return match ? USERNAME_UNIQUE_CONSTRAINTS.has(match[1]) : false;
}

// Update the caller's display name and username (username uniqueness enforced).
export const PATCH = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = PatchBody.safeParse(await req.json().catch(() => null));
  const displayName = parsed.success ? parsed.data.displayName : "";
  const username = parsed.success ? parsed.data.username : "";
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  let result: Record<string, unknown>[];
  try {
    const [users, rows] = await sql.transaction((tx) => [
      tx`SELECT u.id, u.username, u.display_name, u.invite_code
        FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`
        WITH taken AS (
          SELECT EXISTS (
            SELECT 1 FROM users WHERE lower(username) = lower(${username}) AND id <> (${viewer})
          ) AS is_taken
        ),
        upd AS (
          UPDATE users SET display_name = ${displayName}, username = ${username.toLowerCase()}
          WHERE id = (${viewer}) AND ${parsed.success} AND NOT (SELECT is_taken FROM taken)
          RETURNING id
        )
        SELECT (SELECT is_taken FROM taken) AS taken, (SELECT count(*) FROM upd)::int AS updated`,
    ]);
    const user = users[0];
    if (!user) throw new AuthError();
    await markSessionOwner(Number(user.id));
    if (!parsed.success) throw parsed.error;
    if (rows[0]?.taken) badRequest("That username is taken");
    result = [user as Record<string, unknown>];
  } catch (err) {
    if (isUsernameUniqueViolation(err)) badRequest("That username is taken");
    throw err;
  }
  const user = result[0];
  return NextResponse.json({
    user: {
      id: Number(user.id),
      username: username.toLowerCase(),
      displayName,
      inviteCode: user.invite_code,
    },
  });
});
