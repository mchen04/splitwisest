import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { NextRequest } from "next/server";
import { AuthError, markSessionOwner, requireSessionToken, requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { sql } from "@/lib/db";
import {
  activeDraftQuery,
  assertAiChatAccess,
  conversationMessagesQuery,
  mapActiveDraft,
  mapConversationMessages,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  if (!Number.isInteger(Number(rawId))) await requireUser();
  const groupId = parseGroupId(rawId);
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groups, memberRows, categoryRows, conversationRows] = await sql.transaction([
    sql`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    sql`SELECT g.id, g.name, g.currency, g.ai_expense_chat_enabled,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member,
      EXISTS (SELECT 1 FROM users u WHERE u.id = ${viewer} AND u.deleted_at IS NULL) AS is_active
      FROM groups g WHERE g.id = ${groupId}`,
    sql`SELECT u.id, u.display_name, u.username
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}
      ORDER BY u.display_name, u.id`,
    sql`SELECT id, name, icon FROM categories
      WHERE owner_id IS NULL OR owner_id = ${viewer}
      ORDER BY owner_id NULLS FIRST, name`,
    sql`SELECT id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM ai_chat_conversations WHERE group_id = ${groupId} AND user_id = ${viewer}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = assertAiChatAccess(groups[0] as Parameters<typeof assertAiChatAccess>[0]);
  const members = memberRows.map((member) => ({
    id: Number(member.id),
    displayName: member.display_name as string,
    username: member.username as string,
  }));
  const categories = categoryRows.map((category) => ({
    id: Number(category.id),
    name: category.name as string,
    icon: (category.icon as string | null) ?? null,
  }));
  const conversation = conversationRows[0]
    ? { id: Number(conversationRows[0].id), updatedAt: (conversationRows[0].updated_at as string | null) ?? null }
    : null;
  const beforeParam = req.nextUrl.searchParams.get("before");
  const before = beforeParam && Number.isInteger(Number(beforeParam)) ? Number(beforeParam) : null;
  let messages: Awaited<ReturnType<typeof mapConversationMessages>> = { messages: [], hasMore: false };
  let activeDraft = null;
  if (conversation) {
    const [messageRows, draftRows] = await sql.transaction([
      conversationMessagesQuery(sql, conversation.id, Number(user.id), 50, before),
      activeDraftQuery(sql, conversation.id, Number(user.id)),
    ]);
    messages = await mapConversationMessages(messageRows, groupId, Number(user.id), 50);
    activeDraft = await mapActiveDraft(draftRows, Number(user.id), groupId);
  }
  return privateJson(req, {
    group,
    members,
    categories,
    conversation,
    messages: messages.messages,
    activeDraft,
    hasMore: messages.hasMore,
  });
});
