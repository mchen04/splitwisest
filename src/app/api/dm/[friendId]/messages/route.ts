import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, forbidden, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { directMessagesQuery, finishMessagesPage, insertDirectMessage } from "@/lib/messages";
import { readSession } from "@/app/api/_lib/read-session";
import { sql } from "@/lib/db";

type Ctx = { params: Promise<{ friendId: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const friendId = Number((await params).friendId);
  if (!Number.isInteger(friendId)) {
    await requireUser();
    notFound();
  }
  let paged = true;
  const { rows: [friends, rows] } = await readSession((userId) => {
    const built = directMessagesQuery(userId, friendId, req.nextUrl.searchParams);
    paged = built.paged;
    return [
      sql`
        SELECT 1 FROM friendships
        WHERE user_a = LEAST(${userId}, ${friendId}::bigint)
          AND user_b = GREATEST(${userId}, ${friendId}::bigint)`,
      built.query,
    ];
  });
  if (!friends.length) forbidden("You are not friends with this user");
  return privateJson(req, finishMessagesPage(rows, paged));
});

const Body = z.object({ body: z.string().trim().min(1, "Message is empty").max(4000) });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const friendId = Number((await params).friendId);
  if (!Number.isInteger(friendId)) notFound();
  const { body } = Body.parse(await req.json());
  const id = await insertDirectMessage(user.id, friendId, body);
  if (id === null) forbidden("You are not friends with this user");
  return NextResponse.json({ id });
});
