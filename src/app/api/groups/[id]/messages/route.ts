import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readGroup } from "@/app/api/_lib/read-group";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, forbidden } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { finishMessagesPage, groupMessagesQuery, insertGroupMessage } from "@/lib/messages";
import { parseGroupId, requireGroupMember } from "@/lib/groups";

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
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  await requireGroupMember(groupId, user.id);
  const { body } = Body.parse(await req.json());
  const id = await insertGroupMessage(groupId, user.id, body);
  if (id === null) forbidden("You are not a member of this group");
  return NextResponse.json({ id });
});
