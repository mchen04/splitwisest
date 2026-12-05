import { NextRequest, NextResponse } from "next/server";
import { ApiError, badRequest, handler } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { attachmentBytesMatchMime, safeAttachmentFilename } from "@/lib/attachments";
import { buildRouterMessages, MAX_USER_MESSAGE_CHARS } from "@/lib/ai-expense-prompt";
import { callRouter, RouterError } from "@/lib/ai-router";
import { clarificationReply, parseModelOutput, type ParsedModelOutput } from "@/lib/ai-expense-draft";
import { DomainError } from "@/lib/errors";
import {
  appendMessage,
  cancelActiveDraft,
  ensureConversation,
  insertChatAttachment,
  loadActiveDraft,
  loadAiChatContext,
  loadConversationMessages,
  loadRouterHistory,
  parseDraftInput,
  requireAiChatGroup,
  saveActiveDraft,
} from "@/lib/ai-expense-chat";

type Ctx = { params: Promise<{ id: string }> };

const MAX_IMAGES = 2;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_REQUEST_BYTES = MAX_IMAGES * MAX_IMAGE_BYTES + 1024 * 1024;
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/gif"];

interface ReceiptImage {
  mime: string;
  filename: string;
  data: Buffer;
}

function composeBody(parsed: ParsedModelOutput): string {
  const questions = parsed.questions.filter((question) => !parsed.reply.includes(question));
  if (questions.length === 0) return parsed.reply;
  return [parsed.reply, ...questions.map((question) => `- ${question}`)].join("\n");
}

function draftFailureReply(error: unknown): string {
  if (error instanceof DomainError) {
    const detail = error.message
      .replace(/^Please confirm the exact numbers:\s*/i, "")
      .replace(/\.$/, "")
      .trim();
    if (detail) return `I did not save that preview because ${detail}. Please recheck the total, who paid, and who shares it.`;
  }
  return clarificationReply("the numbers did not add up");
}

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireAiChatGroup(groupId, user.id);

  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    badRequest("That message is too large. Attach up to 2 receipts of 3 MB each.");
  }

  const contentType = req.headers.get("content-type") ?? "";
  let text = "";
  let fileValues: File[] = [];
  if (contentType.includes("multipart/form-data")) {
    const form = await req.formData();
    const bodyValue = form.get("body");
    text = typeof bodyValue === "string" ? bodyValue : "";
    fileValues = form.getAll("files").filter((value): value is File => value instanceof File);
  } else {
    const json = await req.json().catch(() => null) as { body?: unknown } | null;
    text = typeof json?.body === "string" ? json.body : "";
  }
  text = text.trim();
  if (text.length > MAX_USER_MESSAGE_CHARS) {
    badRequest(`Message must be ${MAX_USER_MESSAGE_CHARS} characters or fewer.`);
  }
  if (fileValues.length > MAX_IMAGES) badRequest("Attach up to 2 receipt images per message.");
  if (!text && fileValues.length === 0) badRequest("Write a message or attach a receipt.");

  const receipts: ReceiptImage[] = [];
  for (const file of fileValues) {
    if (!ALLOWED_MIME.includes(file.type)) badRequest("Receipt images must be JPEG, PNG, WebP, or GIF.");
    if (file.size <= 0) badRequest("That receipt image is empty.");
    if (file.size > MAX_IMAGE_BYTES) badRequest("Each receipt image must be 3 MB or smaller.");
    const data = Buffer.from(await file.arrayBuffer());
    if (!attachmentBytesMatchMime(data, file.type)) badRequest("That receipt image does not match its file type.");
    receipts.push({ mime: file.type, filename: safeAttachmentFilename(file.name), data });
  }

  if (!process.env.MROUTER_PASSWORD) throw new ApiError("AI chat is temporarily unavailable.", 503);

  const conversationId = await ensureConversation(groupId, user.id);
  const userMessageId = await appendMessage({
    conversationId,
    role: "user",
    body: text || "Receipt attached",
  });
  for (const receipt of receipts) {
    await insertChatAttachment({
      conversationId,
      messageId: userMessageId,
      groupId,
      userId: user.id,
      filename: receipt.filename,
      mime: receipt.mime,
      data: receipt.data,
    });
  }

  const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
  const categoryIds = new Set(context.categories.map((category) => category.id));
  const activeDraft = await loadActiveDraft(conversationId, user.id);
  const history = await loadRouterHistory(conversationId);
  const routerMessages = buildRouterMessages({
    context,
    activeDraft: activeDraft?.fields ?? null,
    history: history.slice(0, -1),
    userText: text,
    receiptNotes: receipts.map(
      (receipt) => `${receipt.filename} (${receipt.mime}, ${receipt.data.length} bytes) is an attached receipt image.`
    ),
    images: receipts.map((receipt) => ({ mime: receipt.mime, base64: receipt.data.toString("base64") })),
  });

  let routed;
  try {
    routed = await callRouter({ messages: routerMessages });
  } catch (error) {
    if (error instanceof RouterError) {
      await requireAiChatGroup(groupId, user.id);
      await appendMessage({ conversationId, role: "assistant", body: error.message, status: "error" });
      const page = await loadConversationMessages(conversationId, 50);
      return NextResponse.json({
        messages: page.messages,
        activeDraft: await loadActiveDraft(conversationId, user.id),
        route: null,
        hasMore: page.hasMore,
        error: error.message,
      });
    }
    throw error;
  }

  await requireAiChatGroup(groupId, user.id);

  const parsed = parseModelOutput(routed.content);
  let body = composeBody(parsed);
  if (parsed.action === "propose_draft") {
    if (!parsed.draft) {
      body = clarificationReply("no complete expense was proposed");
    } else {
      try {
        const memberIds = new Set(context.members.map((member) => member.id));
        const normalized = parseDraftInput(parsed.draft, memberIds, categoryIds);
        await saveActiveDraft({ conversationId, groupId, userId: user.id, draft: normalized });
      } catch (error) {
        body = draftFailureReply(error);
      }
    }
  } else if (parsed.action === "cancel_draft") {
    await cancelActiveDraft(conversationId, user.id);
  }

  await appendMessage({ conversationId, role: "assistant", body, routerMeta: routed.meta });
  const page = await loadConversationMessages(conversationId, 50);
  return NextResponse.json({
    messages: page.messages,
    activeDraft: await loadActiveDraft(conversationId, user.id),
    route: routed.meta,
    hasMore: page.hasMore,
  });
});
