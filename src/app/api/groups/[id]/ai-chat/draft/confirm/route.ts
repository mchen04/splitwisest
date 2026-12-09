import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import { STALE_PREVIEW_MESSAGE, draftContentEquals } from "@/lib/ai-expense-draft";
import { sourceRefsAccessible } from "@/lib/ai-answer-links";
import {
  confirmDraft,
  draftIsAccessible,
  loadAiChatDraftTargetForToken,
  parseDraftInput,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({
  draftId: z.number().int().positive(),
  confirmRequestId: z.string().uuid(),
  revision: z.string().min(1),
  draft: z.unknown().optional(),
});

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const groupId = parseGroupId((await params).id);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const target = await loadAiChatDraftTargetForToken(token, groupId, parsed.success ? parsed.data.draftId : -1);
  if (!parsed.success) throw parsed.error;
  if (!target.conversation) notFound("Conversation not found");
  if (!target.existing) notFound("Expense preview not found");
  const { user, group, conversation, existing, context } = target;
  const body = parsed.data;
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
    memberIds,
  });
  return NextResponse.json(outcome);
});
