import { NextRequest, NextResponse } from "next/server";
import { ApiError, badRequest, handler } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { attachmentBytesMatchMime, safeAttachmentFilename } from "@/lib/attachments";
import {
  buildRouterMessages,
  MAX_HISTORY_MESSAGES,
  MAX_USER_MESSAGE_CHARS,
} from "@/lib/ai-expense-prompt";
import { callRouter, RouterError, type RouterMeta } from "@/lib/ai-router";
import { clarificationReply, parseModelOutput, type ParsedModelOutput } from "@/lib/ai-expense-draft";
import { DomainError } from "@/lib/errors";
import {
  classifyDebtIntent,
  computeCanonicalDebtExplanation,
  formatCanonicalDebtExplanation,
  resolveDebtContext,
  validateDebtLeadIn,
  type DebtEvidenceLink,
} from "@/lib/ai-debt-explanation";
import { compactionConfig, maybeCompactConversation } from "@/lib/ai-chat-compaction";
import {
  appendMessage,
  cancelActiveDraft,
  ensureConversation,
  insertChatAttachment,
  loadActiveDraft,
  loadAiChatContext,
  loadConversationMessages,
  loadRouterWindow,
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
  const config = compactionConfig();
  const compaction = await maybeCompactConversation({
    conversationId,
    currentUserMessageId: userMessageId,
    viewerId: user.id,
    groupName: group.name,
    members: context.members,
  });
  const throughMessageId = compaction.latest?.throughMessageId ?? null;
  const history = await loadRouterWindow(
    conversationId,
    throughMessageId,
    userMessageId,
    compaction.latest ? config.recentWindow : MAX_HISTORY_MESSAGES
  );
  const summary = compaction.latest?.summary ?? null;

  async function complete(args: {
    body: string;
    links?: DebtEvidenceLink[];
    routerMeta?: RouterMeta | null;
    status?: "complete" | "error";
    promptChars: number;
    historyMessagesSent: number;
  }) {
    await appendMessage({
      conversationId,
      role: "assistant",
      body: args.body,
      status: args.status,
      routerMeta: args.routerMeta ?? undefined,
      evidenceLinks: args.links ?? [],
    });
    const page = await loadConversationMessages(conversationId, groupId, user.id, 50);
    return NextResponse.json({
      messages: page.messages,
      activeDraft: await loadActiveDraft(conversationId, user.id),
      route: args.routerMeta ?? null,
      hasMore: page.hasMore,
      compaction: {
        version: compaction.latest?.version ?? null,
        throughMessageId,
        compactedThisTurn: compaction.compactedThisTurn,
        overheadMs: compaction.overheadMs,
        promptChars: args.promptChars,
        historyMessagesSent: args.historyMessagesSent,
      },
    });
  }

  const recentUserBodies = [...history]
    .reverse()
    .filter((message) => message.role === "user")
    .map((message) => message.body);
  const { lastTopic, lastCounterpartyUserId } = resolveDebtContext({
    userBodies: recentUserBodies,
    members: context.members,
    viewerId: user.id,
    fallbackTopic: summary?.activeTopic ?? null,
    fallbackCounterpartyUserId: summary?.lastCounterpartyUserId ?? null,
  });
  const intent = classifyDebtIntent({
    text,
    viewerId: user.id,
    groupName: group.name,
    members: context.members,
    lastTopic,
    lastCounterpartyUserId,
    hasReceiptImages: receipts.length > 0,
  });

  if (intent.kind === "cross_group_denied") {
    return complete({
      body: `AI chat only reads ${group.name}. I can't explain balances from other groups here.`,
      promptChars: 0,
      historyMessagesSent: 0,
    });
  }

  if (intent.kind === "debt_query") {
    if (intent.targetUserId === null) {
      const ids = intent.ambiguousMemberIds.length > 0
        ? intent.ambiguousMemberIds
        : context.members.filter((member) => member.id !== user.id).map((member) => member.id);
      const names = ids.map((id) => context.members.find((member) => member.id === id)?.displayName ?? `Member ${id}`);
      const body = intent.ambiguousMemberIds.length > 0
        ? `Which member do you mean: ${names.join(", ")}?`
        : `Who do you mean? I can explain your balance with any member of ${group.name}: ${names.join(", ")}.`;
      return complete({ body, promptChars: 0, historyMessagesSent: 0 });
    }
    const explanation = await computeCanonicalDebtExplanation({
      groupId,
      groupName: group.name,
      currency: group.currency,
      viewerId: user.id,
      counterpartyId: intent.targetUserId,
    });
    const routerMessages = buildRouterMessages({
      context,
      activeDraft: null,
      history,
      userText: text,
      compactionSummary: summary,
      canonicalLedgerEvidence: explanation,
    });
    const promptChars = JSON.stringify(routerMessages).length;
    let body = formatCanonicalDebtExplanation(explanation);
    let routerMeta: RouterMeta | null = null;
    try {
      const routed = await callRouter({ messages: routerMessages });
      await requireAiChatGroup(groupId, user.id);
      routerMeta = routed.meta;
      const parsed = parseModelOutput(routed.content);
      if ((parsed.action === "chat" || parsed.action === "clarify") && validateDebtLeadIn(parsed.reply)) {
        body = `${parsed.reply.trim()}\n\n${formatCanonicalDebtExplanation(explanation)}`;
      }
    } catch (error) {
      if (!(error instanceof RouterError)) throw error;
      await requireAiChatGroup(groupId, user.id);
    }
    return complete({
      body,
      links: explanation.links,
      routerMeta,
      promptChars,
      historyMessagesSent: history.length,
    });
  }

  const activeDraft = await loadActiveDraft(conversationId, user.id);
  const routerMessages = buildRouterMessages({
    context,
    activeDraft: activeDraft?.fields ?? null,
    history,
    userText: text,
    compactionSummary: summary,
    receiptNotes: receipts.map(
      (receipt) => `${receipt.filename} (${receipt.mime}, ${receipt.data.length} bytes) is an attached receipt image.`
    ),
    images: receipts.map((receipt) => ({ mime: receipt.mime, base64: receipt.data.toString("base64") })),
  });
  const promptChars = JSON.stringify(routerMessages).length;

  let routed;
  try {
    routed = await callRouter({ messages: routerMessages });
  } catch (error) {
    if (error instanceof RouterError) {
      await requireAiChatGroup(groupId, user.id);
      return complete({
        body: error.message,
        status: "error",
        promptChars,
        historyMessagesSent: history.length,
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

  return complete({
    body,
    routerMeta: routed.meta,
    promptChars,
    historyMessagesSent: history.length,
  });
});
