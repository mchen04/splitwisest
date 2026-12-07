import { describe, expect, it } from "vitest";
import {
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
  settleComposer,
  unfinishedNotice,
  waitingNotice,
  withResend,
  type SendAttempt,
} from "../ai-chat/send-state";

interface TestFile {
  key: string;
  file: { name: string };
}

function picked(key: string, name: string): TestFile {
  return { key, file: { name } };
}

function attempt(clientRequestId: string, body: string, files: TestFile[] = []): SendAttempt<TestFile> {
  return { clientRequestId, body, files };
}

describe("exact client request reconciliation", () => {
  it("matches only the assistant row that carries the same clientRequestId", () => {
    const messages = [
      { id: 1, role: "user", clientRequestId: "request-1", requestState: "running" as const },
      { id: 2, role: "assistant", clientRequestId: "request-other" },
      { id: 3, role: "assistant", clientRequestId: "request-1" },
    ];
    expect(reconcileClientRequest(messages, "request-1")).toEqual({
      kind: "answered",
      user: messages[0],
      reply: messages[2],
    });
    expect(landedClientRequest(messages, "request-1")).toEqual({ user: messages[0], replied: true });
    expect(hasAssistantReply(messages, "request-other")).toBe(true);
    expect(hasAssistantReply(messages, "request-2")).toBe(false);
    expect(landedClientRequest(messages, "request-2")).toBeNull();
  });

  it("does not take a later assistant message without our id as our reply", () => {
    const messages = [
      { id: 1, role: "user", clientRequestId: "request-1", requestState: "running" as const },
      { id: 9, role: "assistant" },
    ];
    expect(reconcileClientRequest(messages, "request-1")).toEqual({ kind: "running", user: messages[0] });
    expect(hasAssistantReply(messages, "request-1")).toBe(false);
  });

  it("reads running, unfinished and answered request state", () => {
    const running = [{ id: 1, role: "user", clientRequestId: "a", requestState: "running" as const }];
    const unfinished = [{ id: 1, role: "user", clientRequestId: "a", requestState: "unfinished" as const }];
    const answered = [
      { id: 1, role: "user", clientRequestId: "a", requestState: "answered" as const },
      { id: 2, role: "assistant", clientRequestId: "a" },
    ];
    expect(reconcileClientRequest(running, "a").kind).toBe("running");
    expect(reconcileClientRequest(unfinished, "a").kind).toBe("unfinished");
    expect(reconcileClientRequest(answered, "a").kind).toBe("answered");
  });
});

describe("composer settlement", () => {
  const sent = attempt("request-1", "old text", [picked("a", "a.png")]);

  it("keeps text typed while a send was in flight", () => {
    const result = settleComposer(sent, "old text plus more", [picked("a", "a.png")]);
    expect(result.text).toBe("old text plus more");
    expect(result.files).toEqual([]);
    expect(result.removed.map((file) => file.key)).toEqual(["a"]);
  });

  it("clears only unchanged sent text", () => {
    expect(settleComposer(sent, "old text", []).text).toBe("");
    expect(settleComposer(sent, "  old text  ", []).text).toBe("");
  });

  it("removes sent attachments and keeps attachments added while sending", () => {
    const result = settleComposer(sent, "old text", [picked("a", "a.png"), picked("b", "b.png")]);
    expect(result.files.map((file) => file.key)).toEqual(["b"]);
  });

  it("detects an unchanged attempt by body and file keys", () => {
    expect(isUnchangedAttempt(sent, "old text", [picked("a", "a.png")])).toBe(true);
    expect(isUnchangedAttempt(sent, "edited", [picked("a", "a.png")])).toBe(false);
    expect(isUnchangedAttempt(sent, "old text", [picked("b", "b.png")])).toBe(false);
  });

  it("retries with the original id and snapshot", () => {
    const retried = retryAttempt(sent);
    expect(retried).toEqual(sent);
    expect(retried.files).not.toBe(sent.files);
    expect(settleComposer(sent, "edited text", [picked("a", "a.png")]).text).toBe("edited text");
  });
});

describe("send planning after an unresolved attempt", () => {
  const sent = attempt("request-1", "first text", [picked("a", "a.png")]);

  it("posts edited visible text with a new id when the first attempt never landed", () => {
    const plan = planSendAfterPending(
      sent,
      { text: "edited text", files: [picked("b", "b.png")] },
      { kind: "absent" },
      () => "request-2"
    );
    expect(plan.kind).toBe("post");
    if (plan.kind !== "post") return;
    expect(plan.attempt.clientRequestId).toBe("request-2");
    expect(plan.attempt.body).toBe("edited text");
    expect(plan.attempt.files.map((file) => file.key)).toEqual(["b"]);
  });

  it("does not silently post the same unchanged message twice after it landed", () => {
    const plan = planSendAfterPending(
      sent,
      { text: "first text", files: [picked("a", "a.png")] },
      { kind: "running", user: { id: 1, role: "user", clientRequestId: "request-1" } },
      () => "request-2"
    );
    expect(plan.kind).toBe("already-landed");
  });

  it("posts only the edited part after an earlier attempt landed", () => {
    const plan = planSendAfterPending(
      sent,
      { text: "edited text", files: [picked("a", "a.png"), picked("b", "b.png")] },
      { kind: "answered", user: { id: 1, role: "user" }, reply: { id: 2, role: "assistant" } },
      () => "request-2"
    );
    expect(plan.kind).toBe("post");
    if (plan.kind !== "post") return;
    expect(plan.attempt.body).toBe("edited text");
    expect(plan.attempt.files.map((file) => file.key)).toEqual(["b"]);
  });

  it("blocks a new send when the earlier attempt cannot be checked", () => {
    expect(planSendAfterPending(sent, { text: "edited", files: [] }, null, () => "request-2")).toEqual({
      kind: "blocked",
    });
  });
});

describe("send status copy", () => {
  const sent = attempt("request-1", "hello", [picked("a", "a.png")]);

  it("keeps waiting honestly while the request is still running", () => {
    const user = { id: 1, role: "user", clientRequestId: "request-1" };
    expect(noticeForReconcile({ kind: "running", user }, sent)).toEqual(waitingNotice());
    expect(waitingNotice().message).toBe("Sent. Waiting for the reply.");
  });

  it("offers the same-id retry when the reply did not finish", () => {
    const user = { id: 1, role: "user", clientRequestId: "request-1" };
    const notice = noticeForReconcile({ kind: "unfinished", user }, sent);
    expect(notice?.title).toBe("The reply didn’t finish.");
    expect(notice?.action).toBe("retry");
    expect(notice?.resendBody).toBe("hello");
    expect(notice?.resendFiles).toEqual(["a.png"]);
  });

  it("has no notice for an answered request", () => {
    expect(noticeForReconcile({ kind: "answered", user: { id: 1, role: "user" }, reply: { id: 2, role: "assistant" } }, sent)).toBeNull();
  });

  it("distinguishes not sent, not confirmed and conflict", () => {
    expect(notSentNotice().title).toBe("Message not sent.");
    expect(notSentNotice().action).toBeNull();
    expect(notConfirmedNotice().title).toBe("Message not confirmed.");
    expect(notConfirmedNotice().message).toContain("could confirm");
    expect(notConfirmedNotice().message).not.toContain("was delivered");
    expect(conflictNotice("different content").action).toBe("new");
    expect(conflictNotice("different content").title).toContain("different content");
  });

  it("says what Retry will resend", () => {
    const notice = withResend(notConfirmedNotice(), sent);
    expect(notice.resendBody).toBe("hello");
    expect(notice.resendFiles).toEqual(["a.png"]);
  });

  it("keeps the unfinished copy free of delivery claims", () => {
    expect(unfinishedNotice().message).toContain("didn’t finish");
    expect(unfinishedNotice().message).not.toContain("delivered");
  });
});
