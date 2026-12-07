import { describe, expect, it } from "vitest";
import {
  dmRedirectHref,
  parseChatQuery,
  parseGroupQuery,
  parsePersonQuery,
  positiveId,
} from "../deep-links";

function group(query: string) {
  return parseGroupQuery(new URLSearchParams(query));
}

describe("record ids", () => {
  it("accepts only positive safe integers", () => {
    expect(positiveId("40")).toBe(40);
    expect(positiveId("0")).toBeNull();
    expect(positiveId("-2")).toBeNull();
    expect(positiveId("abc")).toBeNull();
    expect(positiveId(null)).toBeNull();
  });
});

describe("group deep links", () => {
  it("opens an expense with a focused comment", () => {
    const target = group("expense=12&comment=7");
    expect(target.tab).toBe("expenses");
    expect(target.expenseId).toBe(12);
    expect(target.commentId).toBe(7);
    expect(target.clearQuery).toBe(true);
  });

  it("opens an expense with a focused receipt", () => {
    const target = group("expense=12&receipt=9");
    expect(target.tab).toBe("expenses");
    expect(target.expenseId).toBe(12);
    expect(target.receiptId).toBe(9);
  });

  it("opens the balances tab for a payment and adjustment", () => {
    expect(group("tab=balances&payment=40")).toMatchObject({ tab: "balances", paymentId: 40 });
    expect(group("tab=balances&adjustment=3")).toMatchObject({ tab: "balances", adjustmentId: 3 });
  });

  it("opens and highlights a unit on the balances tab", () => {
    expect(group("tab=balances&unit=6")).toMatchObject({ tab: "balances", unitId: 6 });
  });

  it("opens a recurring rule", () => {
    expect(group("recurring=4")).toMatchObject({ recurringId: 4 });
  });

  it("opens the chat tab focused on one message", () => {
    expect(group("tab=chat&message=88")).toMatchObject({ tab: "chat", messageId: 88 });
    expect(group("message=88").tab).toBe("chat");
  });

  it("keeps the existing partial-settlement and add-expense links working", () => {
    expect(group("settle=partial&payer=1&recipient=2").partialSettle).toEqual({ payerId: 1, recipientId: 2 });
    expect(group("add=1").addExpense).toBe(true);
  });

  it("ignores unknown or invalid values", () => {
    const target = group("expense=abc&payment=0&tab=nope");
    expect(target.expenseId).toBeNull();
    expect(target.paymentId).toBeNull();
    expect(target.tab).toBeNull();
    expect(target.clearQuery).toBe(false);
  });
});

describe("person and chat deep links", () => {
  it("opens a direct payment from the person page", () => {
    expect(parsePersonQuery(new URLSearchParams("payment=40"))).toEqual({ paymentId: 40, clearQuery: true });
    expect(parsePersonQuery(new URLSearchParams("payment=0"))).toEqual({ paymentId: null, clearQuery: false });
  });

  it("focuses a direct message", () => {
    expect(parseChatQuery(new URLSearchParams("message=8"))).toEqual({ messageId: 8, clearQuery: true });
  });

  it("keeps the message when redirecting a legacy direct chat", () => {
    expect(dmRedirectHref("57", 8)).toBe("/chat?dm=57&message=8");
    expect(dmRedirectHref("57", null)).toBe("/chat?dm=57");
  });
});
