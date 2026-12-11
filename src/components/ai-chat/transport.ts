import { api, ApiClientError, requestSync } from "@/lib/client";
import type { SendAttempt } from "./send-state";

async function readEventStream<T>(
  res: Response,
  onStage?: (label: string) => void
): Promise<T> {
  if (!res.body) throw new ApiClientError("Request failed", res.status || 500);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];
  let donePayload: { hasValue: boolean; value?: T } = { hasValue: false };

  const flushEvent = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n");
    const name = eventName;
    eventName = "message";
    dataLines = [];
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (name === "stage" && typeof parsed.label === "string") {
      onStage?.(parsed.label);
    } else if (name === "error") {
      const msg = typeof parsed.error === "string" ? parsed.error : "Request failed";
      const status = typeof parsed.status === "number" ? parsed.status : 500;
      throw new ApiClientError(msg, status);
    } else if (name === "done") {
      donePayload = { hasValue: true, value: parsed.payload as T };
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line === "") {
        flushEvent();
      } else if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
      nl = buffer.indexOf("\n");
    }
  }
  flushEvent();
  if (!donePayload.hasValue) throw new ApiClientError("Connection closed before reply finished", 502);
  requestSync(true);
  return donePayload.value as T;
}

export async function postChatAttempt<T, F extends { file: File }>(
  groupId: number,
  attempt: SendAttempt<F>,
  today: string,
  timeZone: string,
  onStage?: (label: string) => void
): Promise<T> {
  const form = new FormData();
  form.append("body", attempt.body);
  form.append("clientRequestId", attempt.clientRequestId);
  form.append("today", today);
  form.append("timeZone", timeZone);
  for (const picked of attempt.files) form.append("files", picked.file, picked.file.name);
  if (!onStage || typeof fetch !== "function") {
    return api<T>(`/api/groups/${groupId}/ai-chat/messages`, { form });
  }
  const res = await fetch(`/api/groups/${groupId}/ai-chat/messages`, {
    method: "POST",
    headers: { Accept: "text/event-stream, application/json" },
    body: form,
  });
  if (res.status === 401 && typeof window !== "undefined" && !location.pathname.startsWith("/login")) {
    location.href = "/login";
    throw new ApiClientError("Not authenticated", 401);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (res.ok && contentType.includes("text/event-stream")) {
    return readEventStream<T>(res, onStage);
  }
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiClientError(typeof json.error === "string" ? json.error : "Request failed", res.status);
  }
  requestSync(true);
  return json as T;
}
