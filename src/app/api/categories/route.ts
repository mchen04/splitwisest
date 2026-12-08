import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";

export const GET = privateHandler(async (req?: NextRequest) => {
  const { rows: [rows] } = await readSession((userId) => [sql`
    SELECT id, name, icon, owner_id FROM categories
    WHERE owner_id IS NULL OR owner_id = ${userId}
    ORDER BY owner_id NULLS FIRST, name`]);
  return privateJson(req, {
    categories: rows.map((c) => ({
      id: Number(c.id),
      name: c.name,
      icon: c.icon,
      custom: c.owner_id !== null,
    })),
  });
});

const Body = z.object({ name: z.string().trim().min(1, "Name is required").max(40) });

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error
    && ("code" in err ? (err as { code?: unknown }).code === "23505" : /duplicate key/i.test(err.message));
}

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const name = parsed.success ? parsed.data.name : "";
  try {
    const [users, rows] = await sql.transaction((tx) => [
      tx`SELECT u.id, u.username, u.display_name, u.invite_code
        FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`
        INSERT INTO categories (name, icon, owner_id)
        SELECT ${name}, 'tag', ${viewer}
        WHERE ${parsed.success}::boolean
          AND ${viewer} IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM categories
            WHERE owner_id IS NULL AND lower(name) = lower(${name})
          )
        RETURNING id`,
    ]);
    const user = users[0];
    if (!user) throw new AuthError();
    await markSessionOwner(Number(user.id));
    if (!parsed.success) throw parsed.error;
    if (rows.length === 0) badRequest("A category with that name already exists");
    return NextResponse.json({ id: Number(rows[0].id), name, icon: "tag", custom: true });
  } catch (err) {
    if (isUniqueViolation(err)) badRequest("A category with that name already exists");
    throw err;
  }
});
