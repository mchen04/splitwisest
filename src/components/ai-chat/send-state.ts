export interface SendAttempt<F> {
  clientRequestId: string;
  body: string;
  files: F[];
}

export interface SendMessageLike {
  id: number;
  role: string;
  clientRequestId?: string | null;
  requestState?: "answered" | "running" | "unfinished" | null;
}

export type RequestReconcile<M extends SendMessageLike> =
  | { kind: "absent" }
  | { kind: "running"; user: M }
  | { kind: "unfinished"; user: M }
  | { kind: "answered"; user: M; reply: M };

export function reconcileClientRequest<M extends SendMessageLike>(
  messages: M[],
  clientRequestId: string
): RequestReconcile<M> {
  const user = messages.find(
    (message) => message.role === "user" && message.clientRequestId === clientRequestId
  );
  if (!user) return { kind: "absent" };
  const reply = messages.find(
    (message) => message.role === "assistant" && message.clientRequestId === clientRequestId
  );
  if (reply) return { kind: "answered", user, reply };
  if (user.requestState === "unfinished") return { kind: "unfinished", user };
  return { kind: "running", user };
}

export function hasAssistantReply(messages: SendMessageLike[], clientRequestId: string): boolean {
  return messages.some(
    (message) =>
      message.role === "assistant" &&
      typeof message.clientRequestId === "string" &&
      message.clientRequestId === clientRequestId
  );
}

export function landedClientRequest(
  messages: SendMessageLike[],
  clientRequestId: string
): { user: SendMessageLike; replied: boolean } | null {
  const user = messages.find(
    (message) => message.role === "user" && message.clientRequestId === clientRequestId
  );
  if (!user) return null;
  return { user, replied: hasAssistantReply(messages, clientRequestId) };
}

export interface FileKey {
  key: string;
}

export function sameFileKeys(left: FileKey[], right: FileKey[]): boolean {
  if (left.length !== right.length) return false;
  const keys = new Set(left.map((file) => file.key));
  return right.every((file) => keys.has(file.key));
}

export function isUnchangedAttempt<F extends FileKey>(
  attempt: SendAttempt<F>,
  text: string,
  files: F[]
): boolean {
  return text.trim() === attempt.body && sameFileKeys(attempt.files, files);
}

export interface ComposerRemainder<F> {
  text: string;
  files: F[];
  removed: F[];
}

export function settleComposer<F extends FileKey>(
  attempt: SendAttempt<F>,
  text: string,
  files: F[]
): ComposerRemainder<F> {
  const sentKeys = new Set(attempt.files.map((file) => file.key));
  const removed = files.filter((file) => sentKeys.has(file.key));
  return {
    text: text.trim() === attempt.body ? "" : text,
    files: files.filter((file) => !sentKeys.has(file.key)),
    removed,
  };
}

export function retryAttempt<F>(attempt: SendAttempt<F>): SendAttempt<F> {
  return {
    clientRequestId: attempt.clientRequestId,
    body: attempt.body,
    files: [...attempt.files],
  };
}

export type SendPlan<F> =
  | { kind: "blocked" }
  | { kind: "already-landed"; remaining: ComposerRemainder<F> }
  | { kind: "post"; attempt: SendAttempt<F>; remaining: ComposerRemainder<F> };

export function planSendAfterPending<F extends FileKey>(
  pending: SendAttempt<F>,
  visible: { text: string; files: F[] },
  outcome: RequestReconcile<SendMessageLike> | null,
  makeId: () => string
): SendPlan<F> {
  if (!outcome) return { kind: "blocked" };
  const landed = outcome.kind !== "absent";
  const remaining = landed
    ? settleComposer(pending, visible.text, visible.files)
    : { text: visible.text, files: [...visible.files], removed: [] };
  if (landed && isUnchangedAttempt(pending, visible.text, visible.files)) {
    return { kind: "already-landed", remaining };
  }
  const body = remaining.text.trim();
  if (!body && remaining.files.length === 0) return { kind: "already-landed", remaining };
  return {
    kind: "post",
    attempt: { clientRequestId: makeId(), body, files: [...remaining.files] },
    remaining,
  };
}

export type SendNoticeKind = "not_sent" | "not_confirmed" | "waiting" | "unfinished" | "conflict";

export interface SendNotice {
  kind: SendNoticeKind;
  title: string;
  message: string;
  action: "retry" | "new" | null;
  resendBody?: string;
  resendFiles?: string[];
}

interface NamedFile {
  file: { name: string };
}

export function withResend<F extends NamedFile>(notice: SendNotice, attempt: SendAttempt<F>): SendNotice {
  return {
    ...notice,
    resendBody: attempt.body,
    resendFiles: attempt.files.map((picked) => picked.file.name),
  };
}

export function notSentNotice(detail?: string | null, retryable = false): SendNotice {
  return {
    kind: "not_sent",
    title: "Message not sent.",
    message: detail && detail.trim() ? detail : "Your message is still here.",
    action: retryable ? "retry" : null,
  };
}

export function notConfirmedNotice(): SendNotice {
  return {
    kind: "not_confirmed",
    title: "Message not confirmed.",
    message: "The connection dropped before we could confirm the send. Your message is still here.",
    action: "retry",
  };
}

export function waitingNotice(): SendNotice {
  return {
    kind: "waiting",
    title: "Message sent.",
    message: "Sent. Waiting for the reply.",
    action: null,
  };
}

export function unfinishedNotice(): SendNotice {
  return {
    kind: "unfinished",
    title: "The reply didn’t finish.",
    message: "Your message was sent, but the reply didn’t finish. Retry to let the server take over.",
    action: "retry",
  };
}

export function conflictNotice(detail?: string | null): SendNotice {
  return {
    kind: "conflict",
    title: "This request was already sent with different content.",
    message: detail && detail.trim()
      ? detail
      : "Your edits are still here. Send them as a new message.",
    action: "new",
  };
}

export function noticeForReconcile<M extends SendMessageLike, F extends NamedFile>(
  outcome: RequestReconcile<M>,
  attempt: SendAttempt<F>
): SendNotice | null {
  if (outcome.kind === "answered") return null;
  if (outcome.kind === "running") return waitingNotice();
  if (outcome.kind === "unfinished") return withResend(unfinishedNotice(), attempt);
  return withResend(notSentNotice(null, true), attempt);
}
