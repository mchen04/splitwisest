import { callRouter, RouterError, type RouterMeta, type RouterMessage, type RouterSuccess, type RouterToolChoice, type RouterToolDefinition } from "./ai-router";
import { collectOutcomeRefs, collectOutcomeSourceRefs, executeTool, validateToolArgs, type SearchCoverage, type ToolContext } from "./ai-tools";
import type { RefInfo, SourceRef } from "./ai-answer-links";
import type { EvidenceSubject } from "./ai-evidence";

export const MAX_TOOL_ROUNDS = 6;
export const MAX_TOOL_CALLS_PER_ROUND = 4;
export const MAX_TOOL_RESULT_CHARS = 8_000;
export const TOOL_LOOP_DEADLINE_MS = 50_000;
const TOOL_TIMEOUT_MESSAGE = "The AI service took too long to check your records, so nothing was recorded and no preview was created. Please try again.";
const FINAL_RETRY_NOTE = "Answer now from the results you have already. If a search said exhaustive is false, say how many you have seen and that more exist; do not call tools.";

export class ToolLoopError extends RouterError {
  constructor(
    message: string,
    status: number,
    readonly toolCalls: ToolAudit[],
    readonly rounds: number,
    readonly meta: RouterMeta,
    readonly finishReason: string | null,
    readonly proposedDraftId: number | null
  ) {
    super(message, status);
  }
}

function warnEmptyReply(round: number, finishReason: string | null, toolCount: number): void {
  console.warn(`AI chat empty reply round=${round} finish_reason=${finishReason ?? "unknown"} tools=${toolCount}`);
}

function sourceRefKey(source: SourceRef): string {
  return `${source.ref}|${source.groupId ?? "null"}`;
}

export interface ToolAudit {
  round: number;
  name: string;
  args: unknown;
  ok: boolean;
  rowCount: number;
  refs: string[];
  ms: number;
  error: string | null;
}

export interface ToolLoopResult {
  content: string;
  meta: RouterMeta;
  toolCalls: ToolAudit[];
  refs: Map<string, RefInfo>;
  sourceRefs: Map<string, SourceRef>;
  subjects: EvidenceSubject[];
  searchCoverage: SearchCoverage[];
  proposedDraftId: number | null;
  composedAnswer?: ToolContext["composedAnswer"];
  rounds: number;
  durationMs: number;
}

type RouterFn = (args: {
  messages: RouterMessage[];
  tools?: RouterToolDefinition[];
  toolChoice?: RouterToolChoice;
  parallelToolCalls?: boolean;
  timeoutMs?: number;
}) => Promise<RouterSuccess>;

function deadlineFor(): number {
  const configured = Number(process.env.AI_TOOL_DEADLINE_MS || TOOL_LOOP_DEADLINE_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : TOOL_LOOP_DEADLINE_MS;
}

function truncate(value: string): string {
  if (value.length <= MAX_TOOL_RESULT_CHARS) return value;
  const suffix = "… [tool result truncated]";
  return `${value.slice(0, Math.max(0, MAX_TOOL_RESULT_CHARS - suffix.length))}${suffix}`;
}

function previewArgs(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return raw;
  }
}

function auditedArgs(name: string, raw: string): unknown {
  try {
    return validateToolArgs(name, raw);
  } catch {
    return previewArgs(raw);
  }
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new RouterError(TOOL_TIMEOUT_MESSAGE, 503));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function stageLabelForTool(name: string): string {
  if (name === "get_balances" || name === "explain_ledger") return "Checking balances…";
  if (name === "search_records" || name === "get_record" || name === "summarize_records") return "Searching records…";
  if (name === "what_if") return "Running what-if…";
  if (name === "propose_expense_draft") return "Preparing expense preview…";
  if (name === "compose_answer") return "Writing reply…";
  return "Working…";
}

export async function runToolLoop(args: {
  messages: RouterMessage[];
  tools: RouterToolDefinition[];
  context: ToolContext;
  router?: RouterFn;
  deadlineMs?: number;
  now?: () => number;
  sourceRefs?: Map<string, SourceRef>;
  toolChoice?: RouterToolChoice;
  onStage?: (label: string) => void;
}): Promise<ToolLoopResult> {
  const router = args.router ?? callRouter;
  const now = args.now ?? (() => Date.now());
  const deadlineMs = args.deadlineMs ?? deadlineFor();
  const startedAt = now();
  const messages = [...args.messages];
  const audits: ToolAudit[] = [];
  const refs = new Map<string, RefInfo>();
  const sourceRefs = args.sourceRefs ?? new Map<string, SourceRef>();
  const subjects: EvidenceSubject[] = [];
  const searchCoverage: SearchCoverage[] = [];
  const turnAbort = new AbortController();
  args.context.signal = turnAbort.signal;
  let meta: RouterMeta = { provider: null, model: null, fallback: null, status: 0 };
  let rounds = 0;
  let lastFinishReason: string | null = null;
  let proposedDraftId: number | null = null;

  try {
  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const elapsed = now() - startedAt;
    if (elapsed >= deadlineMs) {
      turnAbort.abort();
      throw new RouterError(TOOL_TIMEOUT_MESSAGE, 503);
    }
    rounds++;
    const finalRound = round === MAX_TOOL_ROUNDS - 1;
    let toolChoice: RouterToolChoice = "auto";
    if (finalRound) toolChoice = "none";
    else if (round === 0 && args.toolChoice !== undefined) toolChoice = args.toolChoice;
    const request = {
      messages,
      tools: args.tools,
      toolChoice,
      parallelToolCalls: true,
    };
    let response: RouterSuccess;
    let retriedEmpty = false;
    for (;;) {
      const attemptRemaining = deadlineMs - (now() - startedAt);
      if (attemptRemaining <= 0) {
        turnAbort.abort();
        throw new RouterError(TOOL_TIMEOUT_MESSAGE, 503);
      }
      try {
        response = await withDeadline(
          router({ ...request, timeoutMs: attemptRemaining }),
          attemptRemaining,
          () => turnAbort.abort()
        );
      } catch (error) {
        if (error instanceof RouterError && /empty reply/i.test(error.message)) {
          warnEmptyReply(rounds, null, audits.length);
          if (!retriedEmpty) {
            retriedEmpty = true;
            if (finalRound) messages.push({ role: "user", content: FINAL_RETRY_NOTE });
            continue;
          }
          throw new ToolLoopError(error.message, error.status, audits, rounds, meta, lastFinishReason, proposedDraftId);
        }
        throw error;
      }
      lastFinishReason = response.finishReason ?? null;
      meta = response.meta;
      if (response.content.trim() === "" && response.toolCalls.length === 0) {
        warnEmptyReply(rounds, lastFinishReason, audits.length);
        if (!retriedEmpty) {
          retriedEmpty = true;
          if (finalRound) messages.push({ role: "user", content: FINAL_RETRY_NOTE });
          continue;
        }
        if (finalRound) {
          throw new ToolLoopError(
            "The AI service returned an empty reply, so nothing was recorded. Please try again.",
            502,
            audits,
            rounds,
            meta,
            lastFinishReason,
            proposedDraftId
          );
        }
        break;
      }
      break;
    }
    if (finalRound && response.toolCalls.length > 0) {
      for (const call of response.toolCalls) {
        audits.push({
          round: rounds,
          name: call.function.name,
          args: auditedArgs(call.function.name, call.function.arguments),
          ok: false,
          rowCount: 0,
          refs: [],
          ms: 0,
          error: "Tools are not executed in the final text round.",
        });
      }
    }
    if (finalRound && response.content.trim() === "") {
      throw new ToolLoopError(
        "The AI service could not finish checking your records, so nothing was recorded and no preview was created. Please try again.",
        502,
        audits,
        rounds,
        meta,
        lastFinishReason,
        proposedDraftId
      );
    }
    if (response.toolCalls.length === 0 || finalRound) {
      return {
        content: response.content.trim(),
        meta,
        toolCalls: audits,
        refs,
        sourceRefs,
        subjects,
        searchCoverage: mergeSearchCoverage(searchCoverage),
        proposedDraftId,
        composedAnswer: args.context.composedAnswer,
        rounds,
        durationMs: now() - startedAt,
      };
    }

    messages.push({ role: "assistant", content: response.content, tool_calls: response.toolCalls });
    for (let index = 0; index < response.toolCalls.length; index++) {
      const call = response.toolCalls[index];
      if (index >= MAX_TOOL_CALLS_PER_ROUND) {
        const message = "Too many tool calls in one round; this call was not executed.";
        audits.push({
          round: rounds,
          name: call.function.name,
          args: auditedArgs(call.function.name, call.function.arguments),
          ok: false,
          rowCount: 0,
          refs: [],
          ms: 0,
          error: message,
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: message }) });
        continue;
      }
      await args.context.recheckAccess();
      args.onStage?.(stageLabelForTool(call.function.name));
      const callStarted = now();
      const remaining = deadlineMs - (now() - startedAt);
      if (remaining <= 0) {
        turnAbort.abort();
        throw new RouterError(TOOL_TIMEOUT_MESSAGE, 503);
      }
      const outcome = await withDeadline(
        executeTool(args.context, call.function.name, call.function.arguments),
        remaining,
        () => turnAbort.abort()
      );
      const ms = now() - callStarted;
      const outcomeRefs = outcome.ok ? collectOutcomeRefs(outcome) : [];
      const outcomeSourceRefs = outcome.ok ? collectOutcomeSourceRefs(outcome) : [];
      for (const ref of outcomeRefs) {
        if (!refs.has(ref.ref)) refs.set(ref.ref, ref);
      }
      for (const source of outcomeSourceRefs) {
        sourceRefs.set(sourceRefKey(source), source);
      }
      if (outcome.ok) subjects.push(...outcome.subjects ?? []);
      if (outcome.ok && outcome.coverage) searchCoverage.push(outcome.coverage);
      if (outcome.ok && call.function.name === "propose_expense_draft") {
        const raw = outcome.result as { draftId?: unknown } | null;
        const draftId = Number(raw?.draftId);
        if (Number.isSafeInteger(draftId) && draftId > 0) proposedDraftId = draftId;
      }
      audits.push({
        round: rounds,
        name: call.function.name,
        args: auditedArgs(call.function.name, call.function.arguments),
        ok: outcome.ok,
        rowCount: outcome.rowCount,
        refs: outcomeRefs.map((ref) => ref.ref),
        ms,
        error: outcome.error,
      });
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: truncate(JSON.stringify(outcome.result)),
      });
    }
  }
  } catch (error) {
    if (error instanceof ToolLoopError) throw error;
    if (error instanceof RouterError) {
      throw new ToolLoopError(error.message, error.status, audits, rounds, meta, lastFinishReason, proposedDraftId);
    }
    throw error;
  }

  throw new ToolLoopError(
    "The AI service could not finish checking your records, so nothing was recorded and no preview was created. Please try again.",
    502,
    audits,
    rounds,
    meta,
    lastFinishReason,
    proposedDraftId
  );
}

export function mergeSearchCoverage(...lists: SearchCoverage[][]): SearchCoverage[] {
  const merged = new Map<string, SearchCoverage>();
  for (const list of lists) {
    for (const entry of list) {
      const current = merged.get(entry.signature);
      if (!current || entry.covered >= current.covered) merged.set(entry.signature, entry);
    }
  }
  return [...merged.values()];
}
