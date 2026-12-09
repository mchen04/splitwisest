import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import {
  draftIsAccessible,
  loadAiChatDraftTargetForToken,
  parseDraftInput,
  updateDraft,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({
  draftId: z.number().int().positive(),
  draft: z.unknown(),
  expectedRevision: z.string().min(1).optional(),
});

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const groupId = parseGroupId((await params).id);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const target = await loadAiChatDraftTargetForToken(token, groupId, parsed.success ? parsed.data.draftId : -1);
  if (!parsed.success) throw parsed.error;
  if (!target.conversation) notFound("Conversation not found");
  if (!target.existing) notFound("Expense preview not found");
  const { user, existing, context } = target;
  if (!(await draftIsAccessible(existing, user.id, groupId))) {
    throw new DomainError("That preview is no longer available.", 409);
  }
  if (existing.state !== "draft") throw new DomainError("That expense preview is no longer editable.", 409);
  const memberIds = new Set(context.members.map((member) => member.id));
  const categoryIds = new Set(context.categories.map((category) => category.id));
  const draft = parseDraftInput(parsed.data.draft, memberIds, categoryIds, true);
  const updated = await updateDraft({
    draftId: parsed.data.draftId,
    conversationId: target.conversation.id,
    groupId,
    userId: user.id,
    draft,
    expectedRevision: parsed.data.expectedRevision,
  });
  return NextResponse.json({ ok: true, activeDraft: updated });
});
