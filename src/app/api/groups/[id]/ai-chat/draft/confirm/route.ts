import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import { STALE_PREVIEW_MESSAGE, draftContentEquals } from "@/lib/ai-expense-draft";
import { sourceRefsAccessible } from "@/lib/ai-answer-links";
import {
  confirmDraft,
  draftIsAccessible,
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
  revision: z.string().min(1),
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
    const requestMatches = existing.confirm_request_id === body.confirmRequestId;
    const revisionMatches = existing.revision === body.revision;
    if (requestMatches || revisionMatches) {
      const expenseId = existing.confirmed_expense_id === null ? null : Number(existing.confirmed_expense_id);
      const stillVisible = expenseId !== null &&
        await sourceRefsAccessible([{ ref: `expense:${expenseId}`, groupId }], user.id);
      const receiptMessageId = existing.receipt_message_id === null || existing.receipt_message_id === undefined
        ? null
        : Number(existing.receipt_message_id);
      return NextResponse.json({
        ok: true,
        recorded: true,
        expenseId: stillVisible ? expenseId : null,
        idempotent: true,
        receipt: receiptMessageId === null ? null : { location: "private_chat", messageId: receiptMessageId },
      });
    }
    throw new DomainError("A newer version of this preview was already recorded.", 409);
  }
  if (!(await draftIsAccessible(existing, user.id, groupId))) {
    throw new DomainError("That preview is no longer available.", 409);
  }
  if (existing.state === "cancelled") throw new DomainError("That expense preview was cancelled.", 409);
  if (existing.revision !== body.revision) throw new DomainError(STALE_PREVIEW_MESSAGE, 409);
  const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
  const memberIds = new Set(context.members.map((member) => member.id));
  const categoryIds = new Set(context.categories.map((category) => category.id));
  if (body.draft !== undefined) {
    const submitted = parseDraftInput(body.draft, memberIds, categoryIds);
    if (!draftContentEquals(submitted, existing.draft_json)) throw new DomainError(STALE_PREVIEW_MESSAGE, 409);
  }
  const draft = parseDraftInput(existing.draft_json, memberIds, categoryIds);
  const outcome = await confirmDraft({
    groupId,
    groupCurrency: group.currency,
    user,
    conversationId: conversation.id,
    draftId: body.draftId,
    confirmRequestId: body.confirmRequestId,
    revision: body.revision,
    draft,
  });
  return NextResponse.json(outcome);
});
