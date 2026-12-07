import { NextRequest } from "next/server";
import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { loadConversation, loadMessageSources, requireAiChatGroup } from "@/lib/ai-expense-chat";
import { viewerTimeZone } from "@/lib/viewer-time";

type Ctx = { params: Promise<{ id: string; messageId: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const resolved = await params;
  const groupId = parseGroupId(resolved.id);
  await requireAiChatGroup(groupId, user.id);
  const messageId = Number(resolved.messageId);
  if (!Number.isSafeInteger(messageId) || messageId <= 0) notFound("Message not found");
  const conversation = await loadConversation(groupId, user.id);
  if (!conversation) notFound("Message not found");
  const sources = await loadMessageSources({
    conversationId: conversation.id,
    groupId,
    viewerId: user.id,
    messageId,
    after: req.nextUrl.searchParams.get("after"),
    timeZone: viewerTimeZone(req.nextUrl.searchParams.get("timeZone")),
  });
  return privateJson(req, sources);
});
