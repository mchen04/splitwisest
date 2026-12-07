"use client";

import { ApiClientError } from "@/lib/client";
import { Button } from "../ui";
import { CHAT_ACTION_FOCUS } from "./focus";
import type { SendNotice } from "./send-state";

export type {
  SendAttempt,
  SendNotice,
  SendNoticeKind,
  SendMessageLike,
  RequestReconcile,
} from "./send-state";
export {
  conflictNotice,
  hasAssistantReply,
  isUnchangedAttempt,
  landedClientRequest,
  noticeForReconcile,
  notConfirmedNotice,
  notSentNotice,
  planSendAfterPending,
  reconcileClientRequest,
  retryAttempt,
  sameFileKeys,
  settleComposer,
  unfinishedNotice,
  waitingNotice,
  withResend,
} from "./send-state";

export type SendFailureKind = "offline" | "transient" | "rejected";

export interface ReconcileMessage {
  id: number;
  role: string;
  clientRequestId?: string | null;
  requestState?: "answered" | "running" | "unfinished" | null;
}

export function clientRequestIdFor(existing: string | null | undefined, makeId: () => string): string {
  return existing && existing.trim() ? existing : makeId();
}

export function classifySendFailure(error: unknown, online: boolean): SendFailureKind {
  if (!online) return "offline";
  if (error instanceof ApiClientError) {
    if (error.status === 408 || error.status === 429 || error.status >= 500) return "transient";
    return "rejected";
  }
  return "transient";
}

export function sendFailureText(kind: SendFailureKind, detail?: string | null): string {
  if (kind === "offline") return "You’re offline. Your message is still here; reconnect and retry.";
  if (kind === "transient") return "The connection dropped before we could confirm the send. Your message is still here.";
  return detail && detail.trim() ? detail : "Your message was not sent.";
}

export function findClientRequestMessage<T extends ReconcileMessage>(messages: T[], clientRequestId: string): T | null {
  return messages.find((message) => message.role === "user" && message.clientRequestId === clientRequestId) ?? null;
}

export function SendFailureNotice({
  notice,
  message,
  onRetry,
  onSendNew,
}: {
  notice?: SendNotice;
  message?: string;
  onRetry?: () => void;
  onSendNew?: () => void;
}) {
  const shown: SendNotice = notice ?? {
    kind: "not_confirmed",
    title: "Send failed.",
    message: message ?? "",
    action: onRetry ? "retry" : null,
  };
  const waiting = shown.kind === "waiting";
  const retry = shown.action === "retry" && onRetry;
  const sendNew = shown.action === "new" && onSendNew;
  return (
    <div
      role={waiting ? "status" : "alert"}
      className={`space-y-2 rounded-xl px-3 py-2 text-body ${
        waiting ? "bg-subtle text-ink-soft" : "bg-danger-soft text-danger"
      }`}
    >
      <p>
        <span className="font-semibold">{shown.title}</span> {shown.message}
      </p>
      {shown.resendBody !== undefined && (
        <p className="text-meta">
          Will resend: “{shown.resendBody || "attachment only"}”
          {shown.resendFiles && shown.resendFiles.length > 0 ? ` with ${shown.resendFiles.join(", ")}` : ""}
        </p>
      )}
      {(retry || sendNew) && (
        <div className="flex flex-wrap gap-2">
          {retry && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className={CHAT_ACTION_FOCUS}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onRetry}
            >
              Retry
            </Button>
          )}
          {sendNew && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className={CHAT_ACTION_FOCUS}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onSendNew}
            >
              Send as a new message
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
