import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readGroup } from "@/app/api/_lib/read-group";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, forbidden, notFound } from "@/lib/api";
import { markSessionOwner, requireSessionToken } from "@/lib/auth";
import { finishMessagesPage, groupMessagesQuery, insertGroupMessageForToken } from "@/lib/messages";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  let paged = true;
  const { rows: [rows] } = await readGroup((await params).id, (groupId) => {
    const built = groupMessagesQuery(groupId, req.nextUrl.searchParams);
    paged = built.paged;
    return [built.query];
  });
  return privateJson(req, finishMessagesPage(rows, paged));
});

const Body = z.object({ body: z.string().trim().min(1, "Message is empty").max(4000) });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const result = await insertGroupMessageForToken(token, rawId, parsed.success ? parsed.data.body : null);
  await markSessionOwner(result.viewer.id);
  if (result.groupId === null) notFound();
  if (!result.isMember) forbidden("You are not a member of this group");
  if (!parsed.success) throw parsed.error;
  if (!result.message) forbidden("You are not a member of this group");
  return NextResponse.json({ id: result.message.id, message: result.message });
});
