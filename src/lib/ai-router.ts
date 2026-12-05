import { DomainError } from "./errors";
import type { RouterMessage } from "./ai-expense-prompt";

export const ROUTER_DEFAULT_URL = "https://michael-router.vercel.app";
export const ROUTER_MODEL = "automatic";
export const ROUTER_DEFAULT_TIMEOUT_MS = 45_000;

export interface RouterMeta {
  provider: string | null;
  model: string | null;
  fallback: string | null;
  status: number;
}

export interface RouterSuccess {
  content: string;
  meta: RouterMeta;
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

function timeoutFor(): number {
  const configured = Number(process.env.MROUTER_TIMEOUT_MS || ROUTER_DEFAULT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : ROUTER_DEFAULT_TIMEOUT_MS;
}

export async function callRouter(args: {
  messages: RouterMessage[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<RouterSuccess> {
  const password = process.env.MROUTER_PASSWORD;
  if (!password) throw new RouterError("AI chat is temporarily unavailable.", 503);
  const base = (process.env.MROUTER_URL || ROUTER_DEFAULT_URL).replace(/\/+$/, "");
  const doFetch = args.fetchImpl ?? fetch;
  const timeoutMs = args.timeoutMs ?? timeoutFor();
  let response: Response;
  try {
    response = await doFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${password}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: ROUTER_MODEL, messages: args.messages }),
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
  if (!content) {
    throw new RouterError("The AI service returned an empty reply, so nothing was recorded. Please try again.", 502);
  }
  return { content, meta };
}
