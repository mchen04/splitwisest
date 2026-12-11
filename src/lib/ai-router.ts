import { DomainError } from "./errors";

export const ROUTER_DEFAULT_URL = "https://michael-router.michaelluochen1.workers.dev";
export const ROUTER_MODEL = "automatic";
export const ROUTER_DEFAULT_REASONING_EFFORT = "low";
export const ROUTER_DEFAULT_TIMEOUT_MS = 45_000;

export interface RouterMeta {
  provider: string | null;
  model: string | null;
  fallback: string | null;
  status: number;
}

export type RouterContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface RouterToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type RouterMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | RouterContentPart[] }
  | { role: "assistant"; content: string; tool_calls?: RouterToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface RouterToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type RouterToolChoice =
  | "auto"
  | "none"
  | { type: "function"; function: { name: string } };

export interface RouterSuccess {
  content: string;
  toolCalls: RouterToolCall[];
  finishReason: string | null;
  meta: RouterMeta;
  message: { role: "assistant"; content: string; tool_calls?: RouterToolCall[] };
}

export class RouterError extends DomainError {
  constructor(message: string, status = 503) {
    super(message, status);
  }
}

function cleanHeaderValue(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
  return cleaned || null;
}

function readHeader(headers: Headers | Record<string, string | undefined>, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const value = headers[name];
  return typeof value === "string" ? value : null;
}

export function sanitizeRouterMeta(
  headers: Headers | Record<string, string | undefined>,
  status: number
): RouterMeta {
  return {
    provider: cleanHeaderValue(readHeader(headers, "x-router-provider")),
    model: cleanHeaderValue(readHeader(headers, "x-router-model")),
    fallback: cleanHeaderValue(readHeader(headers, "x-router-fallback")),
    status,
  };
}

export function extractAssistantText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const message = (choices[0] as { message?: unknown } | null)?.message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .join("")
      .trim();
  }
  return "";
}

export function extractToolCalls(payload: unknown): RouterToolCall[] {
  if (!payload || typeof payload !== "object") return [];
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const message = (choices[0] as { message?: unknown } | null)?.message;
  if (!message || typeof message !== "object") return [];
  const rawCalls = (message as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(rawCalls)) return [];
  const calls: RouterToolCall[] = [];
  for (const raw of rawCalls) {
    if (!raw || typeof raw !== "object") continue;
    const candidate = raw as Record<string, unknown>;
    const fn = candidate.function;
    if (!fn || typeof fn !== "object") continue;
    const name = (fn as Record<string, unknown>).name;
    const args = (fn as Record<string, unknown>).arguments;
    const id = candidate.id;
    if (typeof name !== "string" || !name.trim()) continue;
    if (typeof args !== "string") continue;
    if (typeof id !== "string" || !id) continue;
    calls.push({ id, type: "function", function: { name, arguments: args } });
  }
  return calls;
}

export function extractFinishReason(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const reason = (choices[0] as { finish_reason?: unknown } | null)?.finish_reason;
  return typeof reason === "string" ? reason : null;
}

function timeoutFor(): number {
  const configured = Number(process.env.MROUTER_TIMEOUT_MS || ROUTER_DEFAULT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : ROUTER_DEFAULT_TIMEOUT_MS;
}

function reasoningEffortFor(): string {
  const configured = (process.env.MROUTER_REASONING_EFFORT || ROUTER_DEFAULT_REASONING_EFFORT).trim();
  return configured || ROUTER_DEFAULT_REASONING_EFFORT;
}

export async function callRouter(args: {
  messages: RouterMessage[];
  tools?: RouterToolDefinition[];
  toolChoice?: RouterToolChoice;
  parallelToolCalls?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RouterSuccess> {
  const password = process.env.MROUTER_PASSWORD;
  if (!password) throw new RouterError("AI chat is temporarily unavailable.", 503);
  const base = (process.env.MROUTER_URL || ROUTER_DEFAULT_URL).replace(/\/+$/, "");
  const doFetch = args.fetchImpl ?? fetch;
  const timeoutMs = args.timeoutMs ?? timeoutFor();
  const body: Record<string, unknown> = {
    model: ROUTER_MODEL,
    messages: args.messages,
    reasoning_effort: reasoningEffortFor(),
  };
  if (args.tools && args.tools.length > 0) body.tools = args.tools;
  if (args.toolChoice !== undefined) body.tool_choice = args.toolChoice;
  if (args.parallelToolCalls !== undefined) body.parallel_tool_calls = args.parallelToolCalls;
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${password}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new RouterError("The AI service could not be reached, so nothing was recorded. Please try again.", 503);
  }
  const meta = sanitizeRouterMeta(response.headers, response.status);
  if (!response.ok) {
    throw new RouterError("The AI service could not process that request, so nothing was recorded. Please try again.", 502);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new RouterError("The AI service returned an unreadable reply, so nothing was recorded. Please try again.", 502);
  }
  const content = extractAssistantText(payload);
  const toolCalls = extractToolCalls(payload);
  if (!content && toolCalls.length === 0) {
    throw new RouterError("The AI service returned an empty reply, so nothing was recorded. Please try again.", 502);
  }
  return {
    content,
    toolCalls,
    finishReason: extractFinishReason(payload),
    meta,
    message: { role: "assistant", content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
  };
}
