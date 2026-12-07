import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest } from "next/server";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import {
  loadActiveDraft,
  loadAiChatContext,
  loadConversation,
  loadConversationMessages,
  requireAiChatGroup,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireAiChatGroup(groupId, user.id);
  const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
  const conversation = await loadConversation(groupId, user.id);
  const beforeParam = req.nextUrl.searchParams.get("before");
  const before = beforeParam && Number.isInteger(Number(beforeParam)) ? Number(beforeParam) : null;
  const history = conversation
    ? await loadConversationMessages(conversation.id, groupId, user.id, 50, before)
    : { messages: [], hasMore: false };
  const activeDraft = conversation ? await loadActiveDraft(conversation.id, user.id, groupId) : null;
  return privateJson(req, {
    group,
    members: context.members,
    categories: context.categories,
    conversation,
    messages: history.messages,
    activeDraft,
    hasMore: history.hasMore,
  });
});
