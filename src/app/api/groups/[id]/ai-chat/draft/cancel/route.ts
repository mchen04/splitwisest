import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, notFound } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { DomainError } from "@/lib/errors";
import { cancelDraftForToken } from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({ draftId: z.number().int().positive() });

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const groupId = parseGroupId((await params).id);
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const result = await cancelDraftForToken({
    token,
    groupId,
    draftId: parsed.success ? parsed.data.draftId : -1,
  });
  if (!parsed.success) throw parsed.error;
  if (!result.conversationExists) notFound("Conversation not found");
  if (result.priorState === null) notFound("Expense preview not found");
  if (result.priorState === "confirmed") throw new DomainError("That expense was already recorded.", 409);
  return NextResponse.json({ ok: true, cancelled: result.cancelled });
});
