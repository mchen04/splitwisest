export type GroupTab = "expenses" | "balances" | "insights" | "chat" | "activity";

export const GROUP_TABS: GroupTab[] = ["expenses", "balances", "insights", "chat", "activity"];

export interface GroupQueryTarget {
  addExpense: boolean;
  tab: GroupTab | null;
  expenseId: number | null;
  commentId: number | null;
  receiptId: number | null;
  paymentId: number | null;
  adjustmentId: number | null;
  recurringId: number | null;
  unitId: number | null;
  messageId: number | null;
  partialSettle: { payerId: number; recipientId: number } | null;
  clearQuery: boolean;
}

export interface PersonQueryTarget {
  paymentId: number | null;
  clearQuery: boolean;
}

export interface ChatQueryTarget {
  messageId: number | null;
  clearQuery: boolean;
}

export function positiveId(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseGroupQuery(searchParams: URLSearchParams): GroupQueryTarget {
  const addExpense = searchParams.get("add") === "1";
  const requestedTab = searchParams.get("tab");
  const tab = requestedTab && GROUP_TABS.includes(requestedTab as GroupTab)
    ? requestedTab as GroupTab
    : null;
  const expenseId = positiveId(searchParams.get("expense"));
  const commentId = positiveId(searchParams.get("comment"));
  const receiptId = positiveId(searchParams.get("receipt"));
  const paymentId = positiveId(searchParams.get("payment"));
  const adjustmentId = positiveId(searchParams.get("adjustment"));
  const recurringId = positiveId(searchParams.get("recurring"));
  const unitId = positiveId(searchParams.get("unit"));
  const messageId = positiveId(searchParams.get("message"));
  const payerId = positiveId(searchParams.get("payer"));
  const recipientId = positiveId(searchParams.get("recipient"));
  const partialSettle = searchParams.get("settle") === "partial" && payerId && recipientId
    ? { payerId, recipientId }
    : null;

  let resolvedTab: GroupTab | null = tab;
  if (expenseId) resolvedTab = "expenses";
  else if (paymentId || adjustmentId || unitId) resolvedTab = "balances";
  else if (messageId) resolvedTab = "chat";

  const clearQuery = addExpense ||
    tab !== null ||
    expenseId !== null || commentId !== null || receiptId !== null ||
    paymentId !== null || adjustmentId !== null || recurringId !== null ||
    unitId !== null || messageId !== null || partialSettle !== null;

  return {
    addExpense,
    tab: resolvedTab,
    expenseId,
    commentId,
    receiptId,
    paymentId,
    adjustmentId,
    recurringId,
    unitId,
    messageId,
    partialSettle,
    clearQuery,
  };
}

export function parsePersonQuery(searchParams: URLSearchParams): PersonQueryTarget {
  const paymentId = positiveId(searchParams.get("payment"));
  return { paymentId, clearQuery: paymentId !== null };
}

export function parseChatQuery(searchParams: URLSearchParams): ChatQueryTarget {
  const messageId = positiveId(searchParams.get("message"));
  return { messageId, clearQuery: messageId !== null };
}

export function dmRedirectHref(friendId: string, messageId: number | null): string {
  const query = new URLSearchParams({ dm: friendId });
  if (messageId !== null) query.set("message", String(messageId));
  return `/chat?${query.toString()}`;
}
