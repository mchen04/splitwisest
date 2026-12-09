"use client";

import { useCallback, useState } from "react";
import { useApiData, useSync } from "@/lib/client";
import type { Member } from "@/components/expense-form";

export interface GroupDetail {
  group: { id: number; name: string; currency: string; inviteCode: string; createdBy: number; autoReconcileUnits: boolean; aiExpenseChatEnabled?: boolean };
  version: string;
  members: (Member & { username: string })[];
  balances: { userId: number; displayName: string; netCents: number }[];
  suggestions: { from: number; to: number; amountCents: number }[];
  units: { id: number; name: string }[];
  unitPeople: { userId: number; displayName: string }[];
  unitBalances: {
    unitId: number;
    name: string;
    reconcile: boolean;
    nets: { userId: number; displayName: string; netCents: number }[];
    gross: { userId: number; owesCents: number; owedCents: number }[];
    transfers: { from: number; to: number; amountCents: number }[];
    obligations: { from: number; to: number; amountCents: number }[];
  }[];
}

export interface Expense {
  id: number;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  convertedCents: number;
  date: string;
  payerId: number;
  payerName: string;
  categoryName: string | null;
  updatedAt: string;
  attachmentCount: number;
  shares: { userId: number; shareCents: number; convertedShareCents: number }[];
}

export interface Recurring {
  id: number;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  payerId: number;
  payerName: string;
  categoryId: number | null;
  categoryName: string | null;
  participantIds: number[];
  notes: string;
  cadence: string;
  nextDate: string;
  anchorDay: number | null;
  active: boolean;
  updatedAt: string;
}

export interface Settlement {
  id: number;
  payerId: number;
  recipientId: number;
  payerName: string;
  recipientName: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  date: string;
  note: string;
  updatedAt: string;
}

export interface GroupActivity {
  id: number;
  actorId: number;
  actorName: string;
  actionText: string;
  type: string;
  summary: string;
  createdAt: string;
}

export function expenseQuery(filters: { q: string; cat: string; payer: string; from: string; to: string }, limit: number) {
  const p = new URLSearchParams();
  if (filters.q.trim()) p.set("q", filters.q.trim());
  if (filters.cat) p.set("categoryId", filters.cat);
  if (filters.payer) p.set("payerId", filters.payer);
  if (filters.from) p.set("from", filters.from);
  if (filters.to) p.set("to", filters.to);
  p.set("limit", String(limit));
  return p;
}

export interface ExpenseResponse { expenses: Expense[]; hasMore: boolean }

export type GroupBalanceSummary = { id: number; title: string; amountCents: number; updatedAt: string };
export type GroupBalancePage = { version: string; balances: GroupBalanceSummary[]; hasMore: boolean; changeCursor: number };
interface InsightExpense {
  categoryName: string | null;
  date: string;
  payerName: string;
  convertedCents: number;
  unitId: number | null;
  unitName: string | null;
}

function useExpenses(
  groupId: number,
  filters: { q: string; cat: string; payer: string; from: string; to: string },
  limit: number,
) {
  const { data, reload } = useApiData<ExpenseResponse>(
    `/api/groups/${groupId}/expenses?${expenseQuery(filters, limit)}`,
    filters.q ? 250 : 0,
    { sync: false },
  );
  return {
    expenses: data?.expenses ?? null,
    hasMoreExpenses: data?.hasMore ?? false,
    reloadExpenses: reload,
  };
}

function useInsightExpenses(groupId: number, enabled: boolean) {
  const path = `/api/groups/${groupId}/expenses?all=1`;
  const { data, error, reload } = useApiData<{ expenses: InsightExpense[]; hasMore: false }>(path, 0, { sync: false, enabled });
  const reloadInsightExpenses = useCallback(() => {
    if (enabled) reload();
  }, [enabled, reload]);
  return { insightExpenses: data?.expenses ?? null, insightError: error, reloadInsightExpenses };
}

function useSettlements(groupId: number, limit: number, enabled: boolean) {
  const { data, reload } = useApiData<{ settlements: Settlement[]; hasMore: boolean }>(
    `/api/groups/${groupId}/settlements?limit=${limit}`,
    0,
    { sync: false, enabled }
  );
  const reloadSettlements = useCallback(() => {
    if (enabled) reload();
  }, [enabled, reload]);
  return { settlements: data?.settlements ?? null, hasMoreSettlements: data?.hasMore ?? false, reloadSettlements };
}

export function useGroupPageData({
  groupId,
  filters,
  expenseLimit,
  settlementLimit,
  insightsEnabled,
  activityEnabled,
  balancesEnabled,
}: {
  groupId: number;
  filters: { q: string; cat: string; payer: string; from: string; to: string };
  expenseLimit: number;
  settlementLimit: number;
  insightsEnabled: boolean;
  activityEnabled: boolean;
  balancesEnabled: boolean;
}) {
  const detailState = useApiData<GroupDetail>(`/api/groups/${groupId}`, 0, { sync: false });
  const recurringState = useApiData<{ recurring: Recurring[] }>(`/api/groups/${groupId}/recurring`, 0, { sync: false });
  const activityState = useApiData<{ activity: GroupActivity[] }>(`/api/groups/${groupId}/activity`, 0, { sync: false, enabled: activityEnabled });
  const { expenses, hasMoreExpenses, reloadExpenses } = useExpenses(groupId, filters, expenseLimit);
  const { insightExpenses, insightError, reloadInsightExpenses } = useInsightExpenses(groupId, insightsEnabled);
  const { settlements, hasMoreSettlements, reloadSettlements } = useSettlements(groupId, settlementLimit, balancesEnabled);
  const [refreshKey, setRefreshKey] = useState(0);
  // Wait for the group detail before blaming a side request, so a missing or
  // forbidden group always reports the detail's own error.
  const loadError = detailState.error
    ? detailState.error
    : detailState.data && (recurringState.error || activityState.error) ? "Some group data could not be refreshed" : null;

  const reloadOverview = useCallback((freshDetail = false) => {
    if (freshDetail) detailState.reloadFresh();
    else detailState.reload();
    recurringState.reload();
    if (activityEnabled) activityState.reload();
    reloadSettlements();
  }, [detailState, recurringState, activityState, activityEnabled, reloadSettlements]);

  const refreshAll = useCallback((freshDetail = false) => {
    reloadOverview(freshDetail);
    reloadExpenses();
    reloadInsightExpenses();
  }, [reloadOverview, reloadExpenses, reloadInsightExpenses]);

  useSync((c, prev) => {
    if (c.activityCursor !== prev.activityCursor) refreshAll(true);
    if (c.messageCursor !== prev.messageCursor) setRefreshKey((k) => k + 1);
  });

  return {
    detail: detailState.data,
    detailSettled: detailState.settled,
    expenses,
    insightExpenses,
    insightError,
    hasMoreExpenses,
    recurring: recurringState.data?.recurring.filter((x) => x.active) ?? [],
    settlements,
    hasMoreSettlements,
    activity: activityState.data?.activity ?? null,
    refreshKey,
    loadError,
    loadDetail: reloadOverview,
    refreshBalancePreview: detailState.reloadFresh,
    refreshRecurring: recurringState.reloadFresh,
    pollBalancePreview: detailState.reloadFreshCoalesced,
    refreshGroupBalanceMutation: () => detailState.reloadFresh(),
    reloadInsights: reloadInsightExpenses,
    refreshAll,
  };
}
