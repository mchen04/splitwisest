import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import {
  draftIsAccessible,
  loadAiChatContext,
  loadConversation,
  loadDraftForUser,
  parseDraftInput,
  requireAiChatGroup,
  updateDraft,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({
  draftId: z.number().int().positive(),
  draft: z.unknown(),
  expectedRevision: z.string().min(1).optional(),
});

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireAiChatGroup(groupId, user.id);
  const body = Body.parse(await req.json());
  const conversation = await loadConversation(groupId, user.id);
  if (!conversation) notFound("Conversation not found");
  const existing = await loadDraftForUser(body.draftId, conversation.id, groupId, user.id);
  if (!(await draftIsAccessible(existing, user.id, groupId))) {
    throw new DomainError("That preview is no longer available.", 409);
  }
  if (existing.state !== "draft") throw new DomainError("That expense preview is no longer editable.", 409);
  const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
  const memberIds = new Set(context.members.map((member) => member.id));
  const categoryIds = new Set(context.categories.map((category) => category.id));
  const draft = parseDraftInput(body.draft, memberIds, categoryIds, true);
  const updated = await updateDraft({
    draftId: body.draftId,
    conversationId: conversation.id,
    groupId,
    userId: user.id,
    draft,
    expectedRevision: body.expectedRevision,
  });
  return NextResponse.json({ ok: true, activeDraft: updated });
});
