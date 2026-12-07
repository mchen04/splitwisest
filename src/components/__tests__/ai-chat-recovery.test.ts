import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CheckedFacts,
  ProposalMessage,
  checkHasContent,
  hasCurrencyAmount,
  listableUnverified,
  proposalCheckLabel,
  type AiCheck,
  type AiProposal,
} from "../ai-expense-chat";
import {
  SendFailureNotice,
  classifySendFailure,
  clientRequestIdFor,
  conflictNotice,
  landedClientRequest,
  notConfirmedNotice,
  sendFailureText,
  waitingNotice,
} from "../ai-chat/send-recovery";
import { ApiClientError } from "@/lib/client";

describe("send recovery", () => {
  it("shows an announced failure with a Retry action", () => {
    const html = renderToStaticMarkup(createElement(SendFailureNotice, {
      message: sendFailureText("transient"),
      onRetry: () => {},
    }));
    expect(html).toContain('role="alert"');
    expect(html).toContain("Retry");
    expect(html).toContain("Your message is still here");
    expect(html).not.toContain("Message not sent.");
  });

  it("does not claim a message was not sent when the send is unconfirmed or still waiting", () => {
    const unconfirmed = renderToStaticMarkup(createElement(SendFailureNotice, {
      notice: notConfirmedNotice(),
      onRetry: () => {},
    }));
    expect(unconfirmed).toContain("Message not confirmed.");
    expect(unconfirmed).not.toContain("Message not sent.");
    expect(unconfirmed).not.toContain("was delivered");
    expect(unconfirmed).toContain("focus-visible:ring-(length:--focus-ring)!");
    const waiting = renderToStaticMarkup(createElement(SendFailureNotice, {
      notice: waitingNotice(),
    }));
    expect(waiting).toContain('role="status"');
    expect(waiting).toContain("Sent. Waiting for the reply.");
    expect(waiting).not.toContain("Message not sent.");
  });

  it("offers sending as a new message after a conflict", () => {
    const html = renderToStaticMarkup(createElement(SendFailureNotice, {
      notice: conflictNotice("This request was already sent with different content."),
      onSendNew: () => {},
    }));
    expect(html).toContain("Send as a new message");
    expect(html).toContain("different content");
  });

  it("classifies offline, transient and rejected failures", () => {
    expect(classifySendFailure(new TypeError("Failed to fetch"), false)).toBe("offline");
    expect(classifySendFailure(new TypeError("Failed to fetch"), true)).toBe("transient");
    expect(classifySendFailure(new ApiClientError("Server error", 503), true)).toBe("transient");
    expect(classifySendFailure(new ApiClientError("Too long", 400), true)).toBe("rejected");
  });

  it("reconciles a landed message and its exact reply without resending", () => {
    const messages = [
      { id: 10, role: "user", clientRequestId: "request-1" },
      { id: 11, role: "assistant", clientRequestId: "other-tab" },
      { id: 12, role: "assistant", clientRequestId: "request-1" },
    ];
    expect(landedClientRequest(messages, "request-1")).toEqual({
      user: messages[0],
      replied: true,
    });
    expect(landedClientRequest(messages, "other-tab")).toBeNull();
    expect(landedClientRequest(messages, "request-2")).toBeNull();
  });

  it("reuses the same client request id on retry", () => {
    let generated = 0;
    expect(clientRequestIdFor("request-1", () => {
      generated += 1;
      return "request-2";
    })).toBe("request-1");
    expect(generated).toBe(0);
    expect(clientRequestIdFor(null, () => "request-2")).toBe("request-2");
  });
});

describe("proposal truth", () => {
  const proposal: AiProposal = {
    draftId: 7,
    state: "saved",
    title: "Coffee",
    amountCents: 1849,
    currency: "USD",
    savedWithEdits: true,
    saved: {
      expenseId: 55,
      href: "/groups/1?expense=55",
      title: "Coffee",
      amountCents: 1849,
      currency: "USD",
      date: "2026-11-20",
      payerName: "Mia",
      shares: [
        { userId: 1, name: "Mia", amountCents: 617 },
        { userId: 2, name: "Ben", amountCents: 616 },
        { userId: 3, name: "Cat", amountCents: 616 },
      ],
    },
  };

  const check: AiCheck = {
    status: "checked",
    appliesTo: "original_suggestion",
    facts: [
      { text: "Estimated total $18.50", scope: "total", groupId: null, groupName: null, informational: false },
    ],
  };

  it("shows the saved outcome and marks changed shares as edited", () => {
    const html = renderToStaticMarkup(createElement(ProposalMessage, {
      body: "The coffee is not saved yet.",
      proposal,
      activeDraftId: null,
      check,
      currentGroupId: 1,
    }));
    expect(html).toContain("Saved with your edits");
    expect(html).toContain("Saved shares");
    expect(html).toContain("Paid by Mia");
    expect(html).toContain("$6.17");
    expect(html).toContain("$6.16");
  });

  it("keeps the original prose and checks behind the disclosure by default", () => {
    const html = renderToStaticMarkup(createElement(ProposalMessage, {
      body: "The coffee is not saved yet.",
      proposal,
      activeDraftId: null,
      check,
      currentGroupId: 1,
    }));
    expect(html).toContain("Show original proposal");
    expect(html).not.toContain("The coffee is not saved yet.");
    expect(html).not.toContain("Estimated total");
    expect(html).not.toContain("Checks on the original suggestion");
    expect(proposalCheckLabel(check)).toBe("Checks on the original suggestion");
    expect(checkHasContent(check)).toBe(true);
  });
});

describe("checked figures", () => {
  it("drops unverified phrases that have no currency amount", () => {
    expect(hasCurrencyAmount("what you owe or are owed")).toBe(false);
    expect(hasCurrencyAmount("Sushi night was $30.00")).toBe(true);
    expect(listableUnverified(["what you owe or are owed", "Sushi night was $30.00"])).toEqual([
      "Sushi night was $30.00",
    ]);
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        status: "partial",
        facts: [],
        unverified: ["what you owe or are owed", "Sushi night was $30.00"],
      },
    }));
    expect(html).toContain("Sushi night was $30.00");
    expect(html).not.toContain("what you owe or are owed");
  });

  it("labels hypothetical and baseline figures", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        status: "mismatch",
        facts: [
          {
            text: "If you paid Ben $20 you would owe $18.34",
            scope: "hypothetical",
            groupId: null,
            groupName: null,
            informational: false,
            hypothetical: true,
          },
          {
            text: "Right now you owe Ben $38.34",
            scope: "group",
            groupId: 1,
            groupName: "Eaters",
            informational: false,
            baseline: true,
          },
        ],
      },
    }));
    expect(html).toContain("Hypothetical");
    expect(html).toContain("Now");
    expect(html).not.toContain("If ...");
  });
});
