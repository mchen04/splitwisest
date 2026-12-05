import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import {
  confirmDraft,
  loadAiChatContext,
  loadConversation,
  loadDraftForUser,
  parseDraftInput,
  requireAiChatGroup,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({
  draftId: z.number().int().positive(),
  confirmRequestId: z.string().uuid(),
  draft: z.unknown().optional(),
});

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireAiChatGroup(groupId, user.id);
  const body = Body.parse(await req.json());
  const conversation = await loadConversation(groupId, user.id);
  if (!conversation) notFound("Conversation not found");
  const existing = await loadDraftForUser(body.draftId, conversation.id, groupId, user.id);
  if (existing.state === "confirmed") {
    return NextResponse.json({
      ok: true,
      expenseId: existing.confirmed_expense_id === null ? null : Number(existing.confirmed_expense_id),
      idempotent: true,
    });
  }
  if (existing.state === "cancelled") throw new DomainError("That expense preview was cancelled.", 409);
  const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
  const memberIds = new Set(context.members.map((member) => member.id));
  const categoryIds = new Set(context.categories.map((category) => category.id));
  const draft = parseDraftInput(body.draft ?? existing.draft_json, memberIds, categoryIds);
  const outcome = await confirmDraft({
    groupId,
    groupCurrency: group.currency,
    user,
    conversationId: conversation.id,
    draftId: body.draftId,
    confirmRequestId: body.confirmRequestId,
    draft,
  });
  return NextResponse.json(outcome);
});
