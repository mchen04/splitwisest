import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, notFound, forbidden } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken, requireUser } from "@/lib/auth";
import { assertExpenseAccess } from "@/lib/expenses";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) {
    await requireUser();
    notFound();
  }
  const { rows: [access, rows] } = await readSession((userId) => [
    sql`SELECT e.group_id,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${userId}) AS is_member
      FROM expenses e WHERE e.id = ${id}`,
    sql`
      SELECT c.id, c.author_id, c.body, c.created_at, u.display_name
      FROM expense_comments c JOIN users u ON u.id = c.author_id
      WHERE c.expense_id = ${id} ORDER BY c.id ASC`,
  ]);
  assertExpenseAccess(access);
  return privateJson(req, {
    comments: rows.map((c) => ({
      id: Number(c.id),
      authorId: Number(c.author_id),
      authorName: c.display_name,
      body: c.body,
      createdAt: c.created_at,
    })),
  });
});

const Body = z.object({ body: z.string().trim().min(1, "Comment is empty").max(2000) });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const rawNumber = Number(rawId);
  const id = Number.isInteger(rawNumber) ? rawNumber : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, access, inserted] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT e.group_id,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewer}) AS is_member
      FROM expenses e WHERE e.id = ${id}`,
    tx`INSERT INTO expense_comments (expense_id, author_id, body)
      SELECT e.id, ${viewer}, ${parsed.success ? parsed.data.body : null}
      FROM expenses e
      WHERE e.id = ${id} AND ${parsed.success}
        AND EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = e.group_id AND gm.user_id = ${viewer}
        )
      RETURNING id, created_at`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(rawNumber)) notFound();
  if (!access[0]) notFound("Expense not found");
  if (!access[0].is_member) forbidden();
  if (!parsed.success) throw parsed.error;
  if (!inserted[0]) forbidden();
  return NextResponse.json({
    comment: {
      id: Number(inserted[0].id),
      authorId: Number(user.id),
      authorName: user.display_name,
      body: parsed.data.body,
      createdAt: inserted[0].created_at as string,
    },
  });
});
