import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { attachmentContentDisposition } from "@/lib/attachments";
import { requireAiChatGroup } from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string; attachmentId: string }> };

export const GET = handler(async (_req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const { id, attachmentId } = await params;
  const groupId = parseGroupId(id);
  await requireAiChatGroup(groupId, user.id);
  const rawId = Number(attachmentId);
  if (!Number.isInteger(rawId)) notFound("Attachment not found");
  const rows = await sql`
    SELECT a.filename, a.mime, a.data
    FROM ai_chat_attachments a
    JOIN ai_chat_conversations c ON c.id = a.conversation_id
    JOIN groups g ON g.id = a.group_id
    WHERE a.id = ${rawId}
      AND a.group_id = ${groupId}
      AND a.user_id = ${user.id}
      AND c.user_id = ${user.id}
      AND c.group_id = ${groupId}
      AND g.ai_expense_chat_enabled`;
  if (rows.length === 0) notFound("Attachment not found");
  const row = rows[0];
  const raw = row.data as unknown;
  const data = typeof raw === "string"
    ? Buffer.from(raw.startsWith("\\x") ? raw.slice(2) : raw, "hex")
    : Buffer.from(raw as Uint8Array);
  return new NextResponse(new Uint8Array(data), {
    headers: {
      "Content-Type": row.mime as string,
      "Content-Disposition": attachmentContentDisposition(row.filename),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
