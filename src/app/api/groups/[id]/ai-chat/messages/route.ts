import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { ApiError, badRequest, handler } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { parseGroupId } from "@/lib/groups";
import { attachmentBytesMatchMime, safeAttachmentFilename } from "@/lib/attachments";
import { DomainError } from "@/lib/errors";
import {
  buildRouterMessages,
  viewerToday,
  MAX_HISTORY_MESSAGES,
  MAX_USER_MESSAGE_CHARS,
} from "@/lib/ai-expense-prompt";
import { viewerTimeZone } from "@/lib/viewer-time";
import { RouterError, type RouterMeta } from "@/lib/ai-router";
import { compactionConfig, maybeCompactConversation } from "@/lib/ai-chat-compaction";
import {
  AI_CHAT_CLAIM_TTL_MS,
  appendMessage,
  claimUserMessage,
  ensureConversation,
  finalizeAssistantReply,
  findClientRequestReply,
  insertChatAttachment,
  loadActiveDraft,
  loadAiChatContext,
  loadConversationMessages,
  loadRouterWindow,
  loadStoredRequest,
  requireAiChatGroup,
  storedRequestMatches,
  type ClaimResult,
} from "@/lib/ai-expense-chat";
import { mergeSearchCoverage, runToolLoop, type ToolAudit } from "@/lib/ai-tool-loop";
import {
  collectOutcomeRefs,
  collectOutcomeSourceRefs,
  executeTool,
  hydrateSelectedSubjects,
  TOOL_DEFINITIONS,
  type SearchCoverage,
  type ToolContext,
} from "@/lib/ai-tools";
import { extractMoneyMentions } from "@/lib/ai-answer-check";
import {
  answerSubjectSelection,
  composeFactAnswer,
  dedupeSubjects,
  filterSubjectsForAccess,
  printedReceiptText,
  renderStoredAnswer,
  subjectAnswerFacts,
  subjectRefs,
  UNSEEN_LEDGER_NOTE,
  type ComposedAnswerRecord,
  type EvidenceSubject,
} from "@/lib/ai-evidence";
import {
  accessibleRefs,
  mergeSourceRefs,
  mergeMessageLinks,
  namedRecordLinks,
  refInfo,
  renderAnswerMarkers,
  resolveStoredSourceRefs,
  sourceRefsAccessible,
  sourceRefsToRefInfos,
  sourceRefKey,
  type RefKind,
  type SourceRef,
} from "@/lib/ai-answer-links";
import type { DebtEvidenceLink } from "@/lib/ai-debt-explanation";

type Ctx = { params: Promise<{ id: string }> };

const MAX_IMAGES = 2;
const MAX_IMAGE_BYTES = 3_145_728;
const MAX_REQUEST_BYTES = 4_500_000;
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const READ_TOOL_NAMES = new Set([
  "search_records", "summarize_records", "get_record", "get_balances", "explain_ledger", "what_if",
]);
const LEDGER_COUNT_CLAIM = /\b\d[\d,]*\s+(?:[A-Za-z][A-Za-z'-]*\s+){0,3}(?:expenses?|payments?|records?|items?|settlements?|charges?|bills?|people|persons?|members?|groups?|runs?)\b/i;
const LIVE_LEDGER_UNAVAILABLE =
  "I could not read your current ledger, so I can't confirm those figures right now. Please try again.";

export const maxDuration = 60;

interface ReceiptImage {
  mime: string;
  filename: string;
  data: Buffer;
}

function searchCoverageNote(coverage: SearchCoverage[]): string {
  const lines = coverage
    .filter((entry) => !entry.exhaustive)
    .map((entry) => {
      const label = entry.kind === "all" ? "matching records" : `${entry.kind.replace(/_/g, " ")} records`;
      const query = entry.query ? ` for "${entry.query}"` : "";
      return `Search coverage${query}: ${entry.covered} of ${entry.total} ${label} covered; more exist.`;
    });
  return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

function statesFigures(answer: string): boolean {
  const sentences = answer.split(/(?<=[.!?])\s+|\n+/);
  return sentences.some((sentence) =>
    !/\?\s*$/.test(sentence) && (extractMoneyMentions(sentence).length > 0 || LEDGER_COUNT_CLAIM.test(sentence))
  );
}

function usedLedgerRead(tools: ToolAudit[] | undefined): boolean {
  return (tools ?? []).some((tool) => tool.ok && READ_TOOL_NAMES.has(tool.name));
}

function errorReplyBody(error: unknown): string {
  if (error instanceof RouterError || error instanceof DomainError) return error.message;
  return "The answer could not be completed because of a server error. Please try again.";
}

function missingAttachments(
  stored: { filename: string; mime: string; data: Buffer }[],
  incoming: ReceiptImage[]
): ReceiptImage[] {
  const remaining = new Map<string, number>();
  const key = (entry: { filename: string; mime: string; data: Buffer }) =>
    `${entry.filename}|${entry.mime}|${entry.data.length}|${entry.data.toString("base64")}`;
  for (const entry of stored) remaining.set(key(entry), (remaining.get(key(entry)) ?? 0) + 1);
  return incoming.filter((entry) => {
    const count = remaining.get(key(entry)) ?? 0;
    if (count === 0) return true;
    remaining.set(key(entry), count - 1);
    return false;
  });
}

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireAiChatGroup(groupId, user.id);

  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    badRequest("That message is too large. Attach up to 2 receipt images per message.");
  }

  const contentType = req.headers.get("content-type") ?? "";
  let text = "";
  let fileValues: File[] = [];
  let clientRequestId: string | null = null;
  let clientToday: string | null = null;
  let clientTimeZone: string | null = null;
  if (contentType.includes("multipart/form-data")) {
    const form = await req.formData();
    const bodyValue = form.get("body");
    text = typeof bodyValue === "string" ? bodyValue : "";
    const requestValue = form.get("clientRequestId");
    clientRequestId = typeof requestValue === "string" ? requestValue : null;
    const todayValue = form.get("today");
    clientToday = typeof todayValue === "string" ? todayValue : null;
    const timeZoneValue = form.get("timeZone");
    clientTimeZone = typeof timeZoneValue === "string" ? timeZoneValue : null;
    fileValues = form.getAll("files").filter((value): value is File => value instanceof File);
  } else {
    const json = await req.json().catch(() => null) as {
      body?: unknown;
      clientRequestId?: unknown;
      today?: unknown;
      timeZone?: unknown;
    } | null;
    text = typeof json?.body === "string" ? json.body : "";
    clientRequestId = typeof json?.clientRequestId === "string" ? json.clientRequestId : null;
    clientToday = typeof json?.today === "string" ? json.today : null;
    clientTimeZone = typeof json?.timeZone === "string" ? json.timeZone : null;
  }
  if (clientRequestId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientRequestId)) {
    badRequest("clientRequestId must be a UUID.");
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
    if (file.size > MAX_IMAGE_BYTES) badRequest("Each receipt image must be 3,145,728 bytes or smaller.");
    const data = Buffer.from(await file.arrayBuffer());
    if (!attachmentBytesMatchMime(data, file.type)) badRequest("That receipt image does not match its file type.");
    receipts.push({ mime: file.type, filename: safeAttachmentFilename(file.name), data });
  }

  if (!process.env.MROUTER_PASSWORD) throw new ApiError("AI chat is temporarily unavailable.", 503);

  const conversationId = await ensureConversation(groupId, user.id);
  const messageBody = text || "Receipt attached";
  let userMessageId: number;
  let attemptToken: string | null = null;
  let claimedThisAttempt = true;
  let storedRequest: Awaited<ReturnType<typeof loadStoredRequest>> = null;
  if (clientRequestId) {
    storedRequest = await loadStoredRequest(conversationId, clientRequestId);
    if (storedRequest && !storedRequestMatches(storedRequest, messageBody, receipts)) {
      throw new DomainError("This request was already sent with different content.", 409);
    }
    attemptToken = randomUUID();
    const claim: ClaimResult = await claimUserMessage({
      conversationId,
      body: messageBody,
      clientRequestId,
      attemptToken,
      claimTtlMs: AI_CHAT_CLAIM_TTL_MS,
    });
    userMessageId = claim.id;
    claimedThisAttempt = claim.claimed;
    if (!claimedThisAttempt) {
      const replyId = await findClientRequestReply(conversationId, clientRequestId);
      if (replyId !== null) {
        return await turnResponse({
          groupId,
          userId: user.id,
          conversationId,
          idempotent: true,
          replyMessageId: replyId,
          clientRequestId,
        });
      }
      return NextResponse.json({
        status: "pending",
        clientRequestId,
        retryAfterMs: Math.max(1000, claim.retryAfterMs),
      }, { status: 202 });
    }
  } else {
    userMessageId = await appendMessage({
      conversationId,
      role: "user",
      body: messageBody,
    });
  }

  async function turnResponse(args: {
    groupId: number;
    userId: number;
    conversationId: number;
    idempotent: boolean;
    replyMessageId: number | null;
    clientRequestId: string | null;
    route?: RouterMeta | null;
    tools?: ToolAudit[];
    compaction?: {
      version: number | null;
      throughMessageId: number | null;
      compactedThisTurn: boolean;
      overheadMs: number;
      promptChars: number;
      historyMessagesSent: number;
    };
  }): Promise<NextResponse> {
    const page = await loadConversationMessages(args.conversationId, args.groupId, args.userId, 50);
    return NextResponse.json({
      messages: page.messages,
      activeDraft: await loadActiveDraft(args.conversationId, args.userId, args.groupId),
      route: args.route ?? null,
      tools: args.tools ?? [],
      hasMore: page.hasMore,
      compaction: args.compaction ?? {
        version: null,
        throughMessageId: null,
        compactedThisTurn: false,
        overheadMs: 0,
        promptChars: 0,
        historyMessagesSent: 0,
      },
      idempotent: args.idempotent,
      clientRequestId: args.clientRequestId,
      replyMessageId: args.replyMessageId,
    });
  }

  try {
    if (claimedThisAttempt) {
      const missing = missingAttachments(storedRequest?.attachments ?? [], receipts);
      for (const receipt of missing) {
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
    }

    const context = await loadAiChatContext(groupId, user.id, group.name, group.currency);
    const config = compactionConfig();
    const compaction = await maybeCompactConversation({
      conversationId,
      currentUserMessageId: userMessageId,
      viewerId: user.id,
      groupId,
      groupName: group.name,
      members: context.members,
    });
    const throughMessageId = compaction.latest?.throughMessageId ?? null;
    const history = await loadRouterWindow(
      conversationId,
      throughMessageId,
      userMessageId,
      compaction.latest ? config.recentWindow : MAX_HISTORY_MESSAGES,
      user.id,
      groupId
    );
    const summary = compaction.latest?.summary ?? null;
    const activeDraft = await loadActiveDraft(conversationId, user.id, groupId);

    async function complete(args: {
      body: string;
      links?: DebtEvidenceLink[];
      routerMeta?: RouterMeta | null;
      status?: "complete" | "error";
      check?: {
        version: 2;
        subjects: EvidenceSubject[];
        hiddenCount: number;
        unsupported: string[];
        explanation?: string;
        coverageNote?: string;
        answer?: ComposedAnswerRecord;
        draftAmount?: { amountCents: number; currency: string };
        receiptRead?: boolean;
      } | null;
      promptChars: number;
      historyMessagesSent: number;
      tools?: ToolAudit[];
      sourceRefs?: SourceRef[];
      evidenceRefs?: SourceRef[];
      proposalDraftId?: number | null;
    }) {
      const finalized = await finalizeAssistantReply({
        conversationId,
        userId: user.id,
        userMessageId,
        attemptToken,
        clientRequestId,
        body: args.body,
        status: args.status ?? "complete",
        routerMeta: args.routerMeta ?? undefined,
        evidenceLinks: args.links ?? [],
        sourceRefs: args.sourceRefs ?? [],
        evidenceRefs: args.evidenceRefs ?? [],
        ledgerCheck: args.check ?? null,
        proposalDraftId: args.proposalDraftId ?? null,
      });
      if (!finalized.won) {
        const replyId = finalized.replyId ?? (clientRequestId ? await findClientRequestReply(conversationId, clientRequestId) : null);
        if (replyId === null) {
          return NextResponse.json({
            status: "pending",
            clientRequestId,
            retryAfterMs: AI_CHAT_CLAIM_TTL_MS,
          }, { status: 202 });
        }
        return await turnResponse({
          groupId,
          userId: user.id,
          conversationId,
          idempotent: true,
          replyMessageId: replyId,
          clientRequestId,
        });
      }
      return await turnResponse({
        groupId,
        userId: user.id,
        conversationId,
        idempotent: false,
        replyMessageId: finalized.messageId,
        clientRequestId,
        route: args.routerMeta ?? null,
        tools: args.tools ?? [],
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

    const receiptNotes = receipts.map(
      (receipt) => `${receipt.filename} (${receipt.mime}, ${receipt.data.length} bytes) is an attached receipt image.`
    );
    const routerMessages = buildRouterMessages({
      context,
      activeDraft: activeDraft?.fields ?? null,
      history: history.map(({ role, body, event, proposal, unverifiedFigures, ledgerFacts, ledgerExplanation }) => ({ role, body, event, proposal, unverifiedFigures, ledgerFacts, ledgerExplanation })),
      userText: text,
      compactionSummary: summary,
      today: viewerToday(clientToday),
      timeZone: viewerTimeZone(clientTimeZone),
      receiptNotes,
      images: receipts.map((receipt) => ({ mime: receipt.mime, base64: receipt.data.toString("base64") })),
    });
    const promptChars = JSON.stringify(routerMessages).length;

    const turnSourceRefs = new Map<string, SourceRef>();
    const addSourceRef = (source: SourceRef) => turnSourceRefs.set(sourceRefKey(source), source);
    addSourceRef({ ref: `group:${groupId}`, groupId });
    for (const message of history) {
      for (const source of message.sourceRefs ?? []) addSourceRef(source);
    }
    for (const source of compaction.latest?.sourceRefs ?? []) addSourceRef(source);
    for (const source of activeDraft?.sourceRefs ?? []) addSourceRef(source);

    const earlierUserTexts = history
      .filter((message) => message.role === "user" && message.body.trim())
      .slice(-5)
      .map((message) => message.body);
    const toolContext: ToolContext & { userText: string; receiptNotes: string[] } = {
      viewerId: user.id,
      groupId,
      groupName: group.name,
      groupCurrency: group.currency,
      conversationId,
      memberIds: new Set(context.members.map((member) => member.id)),
      memberNames: new Map(context.members.map((member) => [member.id, member.displayName])),
      memberUsernames: new Map(context.members.map((member) => [member.id, member.username])),
      categoryIds: new Set(context.categories.map((category) => category.id)),
      timeZone: viewerTimeZone(clientTimeZone),
      attemptToken,
      userText: [...earlierUserTexts, text].filter((entry) => entry.trim()).join("\n"),
      currentMessage: text,
      receiptNotes,
      getTurnSourceRefs: () => [...turnSourceRefs.values()],
      recheckAccess: async () => {
        await requireAiChatGroup(groupId, user.id);
      },
    };

    let loop;
    try {
      loop = await runToolLoop({
        messages: routerMessages,
        tools: TOOL_DEFINITIONS,
        context: toolContext,
        sourceRefs: turnSourceRefs,
      });
    } catch (error) {
      if (error instanceof RouterError) {
        await requireAiChatGroup(groupId, user.id);
        const failed = error as RouterError & {
          toolCalls?: ToolAudit[];
          rounds?: number;
          meta?: RouterMeta;
          finishReason?: string | null;
          proposedDraftId?: number | null;
        };
        return complete({
          body: error.message,
          status: "error",
          tools: failed.toolCalls ?? [],
          routerMeta: {
            ...(failed.meta ?? { provider: null, model: null, fallback: null, status: 0 }),
            rounds: failed.rounds ?? 0,
            finishReason: failed.finishReason ?? null,
          } as RouterMeta,
          sourceRefs: [],
          evidenceRefs: [],
          promptChars,
          historyMessagesSent: history.length,
        });
      }
      throw error;
    }

    await requireAiChatGroup(groupId, user.id);

    const subjects: EvidenceSubject[] = [...(loop.subjects ?? [])];
    const refs = new Map(loop.refs);
    for (const ref of refs.values()) addSourceRef({ ref: ref.ref, groupId: ref.groupId });
    for (const entry of subjectRefs(subjects)) addSourceRef({ ref: entry.ref, groupId: entry.groupId });
    const answer = loop.content;
    let coverage = loop.searchCoverage ?? [];
    const proposedDraftId = loop.proposedDraftId ?? null;
    if (proposedDraftId === null && !usedLedgerRead(loop.toolCalls) && statesFigures(answer)) {
      const readStarted = Date.now();
      let read: Awaited<ReturnType<typeof executeTool>> | null = null;
      try {
        await toolContext.recheckAccess();
        read = await executeTool(toolContext, "get_balances", "{}");
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
      }
      const readMs = Date.now() - readStarted;
      const readAudit: ToolAudit = {
        round: (loop.rounds ?? 0) + 1,
        name: "get_balances",
        args: {},
        ok: read?.ok === true,
        rowCount: read?.rowCount ?? 0,
        refs: read?.ok ? collectOutcomeRefs(read).map((ref) => ref.ref) : [],
        ms: readMs,
        error: read?.ok ? null : read?.error ?? "The lookup failed.",
      };
      if (!read || !read.ok) {
        return complete({
          body: LIVE_LEDGER_UNAVAILABLE,
          status: "error",
          tools: [...loop.toolCalls, readAudit],
          routerMeta: loop.meta,
          sourceRefs: [],
          evidenceRefs: [],
          promptChars,
          historyMessagesSent: history.length,
        });
      }
      for (const ref of collectOutcomeRefs(read)) {
        if (!refs.has(ref.ref)) refs.set(ref.ref, ref);
      }
      for (const source of collectOutcomeSourceRefs(read)) {
        turnSourceRefs.set(sourceRefKey(source), source);
      }
      subjects.push(...(read.subjects ?? []));
      coverage = mergeSearchCoverage(coverage, read.coverage ? [read.coverage] : []);
      loop = {
        ...loop,
        toolCalls: [...loop.toolCalls, readAudit],
      };
    }
    const hasFinancialSubject = subjects.some((subject) =>
      subject.kind !== "record" || (subject.recordKind === "expense" || subject.recordKind === "payment" || subject.recordKind === "adjustment")
    );
    if (!(toolContext.composedAnswer ?? loop.composedAnswer) && hasFinancialSubject) {
      try {
        await toolContext.recheckAccess();
        const retry = await runToolLoop({
          messages: [
            ...routerMessages,
            { role: "assistant", content: answer },
            { role: "user", content: "Call compose_answer with the ledger facts you already read, including any detail facts you need, before answering." },
          ],
          tools: TOOL_DEFINITIONS,
          context: toolContext,
          sourceRefs: turnSourceRefs,
        });
        for (const [key, ref] of retry.refs) if (!refs.has(key)) refs.set(key, ref);
        for (const ref of collectOutcomeSourceRefs({ ok: true, result: {}, refs: [...retry.refs.values()], rowCount: 0, error: null })) {
          turnSourceRefs.set(sourceRefKey(ref), ref);
        }
        subjects.push(...(retry.subjects ?? []));
        coverage = mergeSearchCoverage(coverage, retry.searchCoverage ?? []);
        loop = { ...retry, toolCalls: [...loop.toolCalls, ...retry.toolCalls] };
      } catch {
        void 0;
      }
    }
    const status = "complete" as const;
    const structured = toolContext.composedAnswer ?? loop.composedAnswer;
    const structuredIds = new Set(structured?.subjectIds ?? []);
    const selection = structured
      ? { subjects: dedupeSubjects(subjects.filter((subject) => structuredIds.has(subject.id))), hiddenCount: 0 }
      : answerSubjectSelection(subjects, answer);
    const hydratedSelection = await hydrateSelectedSubjects(toolContext, selection.subjects);
    const hydratedById = new Map(hydratedSelection.map((subject) => [subject.id, subject]));
    const completeSubjects = subjects.map((subject) => hydratedById.get(subject.id) ?? subject);
    const returned = refs;
    for (const ref of refs.values()) {
      addSourceRef({ ref: ref.ref, groupId: ref.groupId });
    }
    const subjectInfos = subjectRefs(completeSubjects).map((entry) =>
      refInfo(entry.kind as RefKind, Number(entry.recordId ?? 0), entry.label, entry.groupId)
    );
    for (const info of subjectInfos) addSourceRef({ ref: info.ref, groupId: info.groupId });
    const evidenceRefs = [...new Map(
      [...returned.values(), ...subjectInfos]
        .filter((ref) => ref.label)
        .map((ref) => [`${ref.ref}:${ref.groupId ?? "null"}`, { ref: ref.ref, groupId: ref.groupId }])
    ).values()];
    const accessible = await accessibleRefs([...returned.values(), ...subjectInfos], user.id);
    const storedSubjects = filterSubjectsForAccess(hydratedSelection, accessible);
    const hiddenCount = selection.hiddenCount + Math.max(0, hydratedSelection.length - storedSubjects.length);
    const drafted = proposedDraftId === null ? null : await loadActiveDraft(conversationId, user.id, groupId);
    const typedAmounts = drafted?.fields
      ? [{ amountCents: drafted.fields.amountCents, currency: drafted.fields.currency }]
      : [];
    const visibleIds = new Set(storedSubjects.map((subject) => subject.id));
    const structuredFacts = structured?.facts.filter((fact) => visibleIds.has(fact.subjectId)) ?? [];
    const droppedFacts = (structured?.facts.length ?? 0) - structuredFacts.length;
    const hasFinancial = storedSubjects.some((subject) =>
      subject.kind !== "record" || (subject.recordKind === "expense" || subject.recordKind === "payment" || subject.recordKind === "adjustment")
    );
    const receiptTurn = receipts.length > 0;
    const mixedReceipt = receiptTurn && (storedSubjects.length > 0 || Boolean(structured));
    const pureReceipt = receiptTurn && storedSubjects.length === 0 && hiddenCount === 0 && !structured;
    const totalHidden = structured ? structured.hiddenCount + droppedFacts : hiddenCount;
    const answerRecord: ComposedAnswerRecord | null = structured
      ? {
        note: receiptTurn
          ? printedReceiptText(structured.note).text || printedReceiptText(answer, true).text
          : structuredFacts.length > 0 && hasFinancial ? "" : structured.note,
        facts: structuredFacts,
        hiddenCount: structured.hiddenCount + droppedFacts,
      }
      : pureReceipt || mixedReceipt
        ? (() => {
          const receipt = printedReceiptText(answer, mixedReceipt);
          const note = pureReceipt && receipt.removedLedgerClaim
            ? [receipt.text, UNSEEN_LEDGER_NOTE].filter(Boolean).join("\n\n")
            : receipt.text;
          return {
            note,
            facts: mixedReceipt ? subjectAnswerFacts(storedSubjects, user.id) : [],
            hiddenCount: 0,
          };
        })()
        : null;
    const composed = answerRecord !== null
      ? {
        body: renderStoredAnswer(answerRecord),
        explanation: answerRecord.note,
        removedMoney: false,
      }
      : composeFactAnswer(
        answer,
        storedSubjects,
        text,
        typedAmounts,
        user.id,
        false
      );
    const coverageNote = searchCoverageNote(coverage);
    const check = receiptTurn || storedSubjects.length > 0 || totalHidden > 0 || answerRecord !== null || typedAmounts.length > 0
      ? {
        version: 2 as const,
        subjects: storedSubjects,
        hiddenCount: totalHidden,
        unsupported: [],
        explanation: receiptTurn && answerRecord === null ? composed.body : composed.explanation,
        ...(answerRecord ? { answer: answerRecord } : {}),
        ...(typedAmounts[0] ? { draftAmount: typedAmounts[0] } : {}),
        ...(receiptTurn ? { receiptRead: true } : {}),
        ...(coverageNote ? { coverageNote } : {}),
      }
      : null;
    const markerLinks = renderAnswerMarkers(answer, returned, accessible).links;
    const named = namedRecordLinks(composed.body, [...returned.values(), ...subjectInfos], accessible, 12);
    const links = mergeMessageLinks(markerLinks, [], accessible, 12, named);
    const allSourceRefs = mergeSourceRefs(
      [{ ref: `group:${groupId}`, groupId }],
      ...history.map((message) => message.sourceRefs ?? []),
      compaction.latest?.sourceRefs ?? [],
      activeDraft?.sourceRefs ?? [],
      [...turnSourceRefs.values()]
    );
    const requiredSourceRefs = await resolveStoredSourceRefs(
      allSourceRefs.filter((source) => !source.ref.startsWith("person:")),
      user.id,
      sourceRefsAccessible
    );
    if (requiredSourceRefs === null) {
      return complete({
        body: "The answer could not be saved because one or more referenced records are no longer accessible.",
        status: "error",
        tools: loop.toolCalls,
        routerMeta: loop.meta,
        sourceRefs: [],
        evidenceRefs: [],
        promptChars,
        historyMessagesSent: history.length,
      });
    }
    const personSourceRefs = mergeSourceRefs(allSourceRefs.filter((source) => source.ref.startsWith("person:")));
    const keptPersons: SourceRef[] = [];
    const personAccessible = async (entries: SourceRef[], viewerId: number) => {
      const infos = sourceRefsToRefInfos(entries);
      if (infos === null) return false;
      if (infos.length === 0) return true;
      const personAccess = await accessibleRefs(infos, viewerId);
      return infos.every((info) => personAccess.has(info.ref));
    };
    for (const source of personSourceRefs) {
      const resolved = await resolveStoredSourceRefs([source], user.id, personAccessible);
      if (resolved) keptPersons.push(...resolved);
    }
    const storedSourceRefs = mergeSourceRefs(requiredSourceRefs, keptPersons);

    const mainBody = composed.body || "I could not finish that answer. Please ask again.";
    const answerBody = coverageNote
      ? `${mainBody.slice(0, Math.max(0, 4_000 - coverageNote.length))}${coverageNote}`
      : mainBody.slice(0, 4_000);
    return complete({
      body: answerBody,
      links,
      routerMeta: loop.meta,
      status,
      check,
      sourceRefs: storedSourceRefs,
      evidenceRefs,
      proposalDraftId: proposedDraftId,
      promptChars,
      historyMessagesSent: history.length,
      tools: loop.toolCalls,
    });
  } catch (error) {
    if (attemptToken !== null) {
      try {
        const failed = await finalizeAssistantReply({
          conversationId,
          userId: user.id,
          userMessageId,
          attemptToken,
          clientRequestId,
          body: errorReplyBody(error),
          status: "error",
          sourceRefs: [],
          evidenceRefs: [],
          proposalDraftId: null,
        });
        if (failed.won || failed.replyId !== null) {
          return await turnResponse({
            groupId,
            userId: user.id,
            conversationId,
            idempotent: !failed.won,
            replyMessageId: failed.messageId ?? failed.replyId,
            clientRequestId,
          });
        }
        if (clientRequestId) {
          return NextResponse.json({
            status: "pending",
            clientRequestId,
            retryAfterMs: AI_CHAT_CLAIM_TTL_MS,
          }, { status: 202 });
        }
      } catch {
        void error;
      }
    }
    throw error;
  }
});
