import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import {
  cancelDraft,
  loadConversation,
  requireAiChatGroup,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({ draftId: z.number().int().positive() });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  await requireAiChatGroup(groupId, user.id);
  const body = Body.parse(await req.json());
  const conversation = await loadConversation(groupId, user.id);
  if (!conversation) notFound("Conversation not found");
  const outcome = await cancelDraft({
    groupId,
    userId: user.id,
    conversationId: conversation.id,
    draftId: body.draftId,
  });
  return NextResponse.json(outcome);
});
