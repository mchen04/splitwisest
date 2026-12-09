"use client";

import { Suspense, memo, useCallback, useEffect, useLayoutEffect, useRef, useState, use } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Plus, HandCoins, Download, Pencil, Trash2, Receipt, Paperclip,
  RefreshCcw, MessageSquare, ScrollText, Scale, Search, X, PieChart, Settings, Copy, ChevronDown, ChevronRight, Users,
  SlidersHorizontal, MoreHorizontal, CalendarPlus, CircleStop, Sparkles,
} from "lucide-react";
import {
  api, apiCached, ApiClientError, fmtMoney, fmtDate, fmtTime, useMe, useFilters, useApiData, useSync,
  forgetExpenseDetails, refreshExpenseDetails, patchReadCache,
} from "@/lib/client";
import { AppShell, useOffline } from "@/components/shell";
import {
  Card, CardHeader, Money, EmptyState, Button, Avatar, Input, Select, Modal, Menu, MenuItem, DateField, IconButton,
  RowMeta, RowTitle, SectionLabel, toast, confirmAction,
} from "@/components/ui";
import { readExpenseDraft } from "@/components/expense-draft";
import { ExpenseForm, type ExistingExpense } from "@/components/expense-form";
import { SettleModal } from "@/components/settle-modal";
import { RecurringModal, type ExistingRecurring } from "@/components/recurring-modal";
import { GroupSettingsModal } from "@/components/group-settings-modal";
import type { ExistingGroupBalance } from "@/components/group-balance-form";
import { ActivityIcon, ActivitySummary } from "@/components/activity-summary";
import { ChatPane } from "@/components/chat";
import { parseGroupQuery } from "@/components/deep-links";
import { TARGET_ROW_CLASS, positiveRecordId } from "@/components/ai-chat/record-targets";
import { UnitDebts } from "@/components/group-net";
import {
  Expense, Recurring, Settlement, useGroupPageData, expenseQuery,
  type ExpenseResponse, type GroupBalancePage, type GroupBalanceSummary, type GroupDetail,
} from "./use-group-page-data";
import { formatUnitAmount } from "@/lib/units";
import { describeGroupHeaderBalance, describeGroupHeaderUnitBalances } from "@/lib/group-header-balance";
import { groupBalanceAfterRow } from "@/lib/settlement-copy";

const GroupBalanceForm = dynamic(() => import("@/components/group-balance-form").then((m) => m.GroupBalanceForm));
const ExpenseDetailModal = dynamic(() => import("@/components/expense-detail").then((m) => m.ExpenseDetailModal));
const SpendCharts = dynamic(() => import("@/components/spend-charts").then((m) => m.SpendCharts));

const GROUP_MODULE_PRELOADS = [
  () => import("@/components/group-balance-form"),
  () => import("@/components/expense-detail"),
];
const groupModulesPreloaded = new Set<() => Promise<unknown>>();
function preloadGroupModules() {
  for (const load of GROUP_MODULE_PRELOADS) {
    if (groupModulesPreloaded.has(load)) continue;
    groupModulesPreloaded.add(load);
    void load().catch(() => { groupModulesPreloaded.delete(load); });
  }
}

type Tab = "expenses" | "balances" | "insights" | "chat" | "activity";

// Reads deep-link query params inside its own Suspense boundary, so the rest of
// the page renders into the statically generated per-id shell.
function GroupQuery({ onQuery }: { onQuery: (searchParams: URLSearchParams) => void }) {
  const searchParams = useSearchParams();
  useEffect(() => onQuery(searchParams), [searchParams, onQuery]);
  return null;
}

function recurringToExisting(rule: Recurring): ExistingRecurring {
  return {
    id: rule.id,
    title: rule.title,
    amountCents: rule.amountCents,
    currency: rule.currency,
    unitId: rule.unitId,
    unitName: rule.unitName,
    payerId: rule.payerId,
    categoryId: rule.categoryId,
    participantIds: rule.participantIds,
    notes: rule.notes,
    cadence: rule.cadence === "weekly" ? "weekly" : "monthly",
    nextDate: rule.nextDate,
    anchorDay: rule.anchorDay,
    active: rule.active,
    updatedAt: rule.updatedAt,
  };
}

function useStableCallback<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const ref = useRef(callback);
  useLayoutEffect(() => {
    ref.current = callback;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

function monthOf(date: string) {
  return new Date(String(date).slice(0, 10) + "T00:00:00").toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

type GroupFilters = { q: string; cat: string; payer: string; from: string; to: string };

const ExpensesPanel = memo(function ExpensesPanel({
  expenses,
  hasMoreExpenses,
  detail,
  me,
  filters,
  filtersActive,
  filterCount,
  showFilters,
  categories,
  recurringCount,
  hideExpenseTools,
  onFilterChange,
  onResetFilters,
  onToggleFilters,
  onOpenRecurring,
  onLoadMore,
  onOpenExpense,
  onAddExpense,
  onEditExpense,
  onDeleteExpense,
  onCopyInvite,
}: {
  expenses: Expense[] | null;
  hasMoreExpenses: boolean;
  detail: GroupDetail | null;
  me: { id: number } | null;
  filters: GroupFilters;
  filtersActive: boolean;
  filterCount: number;
  showFilters: boolean;
  categories: { id: number; name: string }[] | null;
  recurringCount: number;
  hideExpenseTools: boolean;
  onFilterChange: (key: keyof GroupFilters, value: string) => void;
  onResetFilters: () => void;
  onToggleFilters: () => void;
  onOpenRecurring: () => void;
  onLoadMore: () => void;
  onOpenExpense: (id: number) => void;
  onAddExpense: () => void;
  onEditExpense: (id: number) => void;
  onDeleteExpense: (expense: Expense) => void;
  onCopyInvite: () => void;
}) {
  return (
    <Card className="flex flex-col md:h-full md:min-h-0">
      <div className={`${hideExpenseTools ? "hidden" : "flex"} items-center gap-1.5 border-b border-line p-2 md:shrink-0`}>
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" />
          <Input value={filters.q} onChange={(e) => onFilterChange("q", e.target.value)} placeholder="Search" className="pl-8" aria-label="Search expenses" />
        </div>
        <Button
          variant={showFilters || filtersActive ? "secondary" : "ghost"}
          onClick={onToggleFilters}
          aria-expanded={showFilters || filterCount > 0}
          aria-label={filterCount ? `Filters, ${filterCount} on` : "Filters"}
          className="min-w-[var(--control-h)] !px-2.5"
        >
          <SlidersHorizontal className="h-4 w-4" />
          <span>Filters</span>
          {filterCount > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1 text-meta font-bold text-on-accent">{filterCount}</span>}
        </Button>
        <Button
          variant="ghost"
          onClick={onOpenRecurring}
          aria-label={`Recurring expenses${recurringCount ? `, ${recurringCount}` : ""}`}
          className="min-w-[var(--control-h)] !px-2.5"
        >
          <RefreshCcw className="h-4 w-4" />
          <span>Recurring</span>
          {recurringCount > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-subtle px-1 text-meta font-semibold text-ink-soft">{recurringCount}</span>}
        </Button>
      </div>
      {!hideExpenseTools && (showFilters || filterCount > 0) && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2 border-b border-line p-2 md:shrink-0">
          <Select value={filters.cat} onChange={(e) => onFilterChange("cat", e.target.value)} aria-label="Filter by category">
            <option value="">All categories</option>
            {(categories ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
          <Select value={filters.payer} onChange={(e) => onFilterChange("payer", e.target.value)} aria-label="Filter by payer">
            <option value="">All payers</option>
            {detail?.members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
          </Select>
          <DateField label="From" value={filters.from} onChange={(e) => onFilterChange("from", e.target.value)} aria-label="From date" />
          <DateField label="To" value={filters.to} onChange={(e) => onFilterChange("to", e.target.value)} aria-label="To date" />
          {filtersActive && (
            <button
              onClick={onResetFilters}
              className="col-span-full inline-flex min-h-[var(--control-h-sm)] items-center gap-1 justify-self-start rounded-lg px-1 text-body font-medium text-accent hover:bg-accent-soft"
            >
              <X className="h-4 w-4" /> Clear filters
            </button>
          )}
        </div>
      )}
      <div className="md:min-h-0 md:flex-1 md:overflow-y-auto">
      {expenses === null ? (
        <div className="space-y-2 p-3">
          {[...Array(4)].map((_, i) => <div key={i} className="skeleton h-12 w-full" />)}
        </div>
      ) : expenses.length === 0 ? (
        <EmptyState
          icon={<Receipt className="h-6 w-6" />}
          title={filtersActive ? "No expenses match your filters" : "No expenses yet"}
          hint={filtersActive
            ? "Try clearing the filters."
            : (detail?.members.length ?? 0) <= 1
              ? "Invite someone to join this group, then add your first shared expense."
              : "Add the first shared expense to get rolling."}
          action={
            filtersActive ? (
              <Button variant="secondary" onClick={onResetFilters}><X className="h-4 w-4" /> Clear filters</Button>
            ) : (
              <div className="flex flex-wrap items-center justify-center gap-2">
                {(detail?.members.length ?? 0) <= 1 ? (
                  <>
                    <Button onClick={onCopyInvite} disabled={!detail}>
                      <Copy className="h-4 w-4" /> Copy invite link
                    </Button>
                    <Button id="add-expense-trigger" variant="secondary" onClick={onAddExpense}>
                      <Plus className="h-4 w-4" /> Add expense
                    </Button>
                  </>
                ) : (
                  <>
                    <Button id="add-expense-trigger" onClick={onAddExpense}>
                      <Plus className="h-4 w-4" /> Add expense
                    </Button>
                    <Button variant="secondary" onClick={onCopyInvite} disabled={!detail}>
                      <Copy className="h-4 w-4" /> Copy invite link
                    </Button>
                  </>
                )}
              </div>
            )
          }
        />
      ) : (
        <ul>
          {expenses.map((e, index) => {
            const myShare = me ? (e.shares.find((s) => s.userId === me.id)?.convertedShareCents ?? 0) : 0;
            const month = monthOf(e.date);
            const newMonth = index === 0 || month !== monthOf(expenses[index - 1].date);
            const day = new Date(String(e.date).slice(0, 10) + "T00:00:00");
            return (
              <li key={e.id}>
                {newMonth && <SectionLabel className="border-b border-line bg-subtle px-3.5 py-1">{month}</SectionLabel>}
                <div className="group flex min-h-[var(--row-h)] items-stretch gap-2 border-b border-line px-3.5">
                  <button
                    onClick={() => onOpenExpense(e.id)}
                    onPointerEnter={preloadGroupModules}
                    onFocus={preloadGroupModules}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1.5 text-left focus-visible:outline-none focus-visible:ring-[var(--focus-ring)] focus-visible:ring-accent-soft"
                    aria-label={`View ${e.title}`}
                  >
                    <span className="w-9 shrink-0 text-center" aria-hidden>
                      <span className="block text-meta font-semibold uppercase text-ink-faint">{day.toLocaleDateString("en-US", { month: "short" })}</span>
                      <span className="block text-row font-semibold leading-none">{day.getDate()}</span>
                    </span>
                    <span className="min-w-0 flex-1">
                      <RowTitle>
                        {e.title}
                        {e.attachmentCount > 0 && <Paperclip className="ml-1.5 inline h-3.5 w-3.5 text-ink-faint" aria-label="Has receipt" />}
                      </RowTitle>
                      <RowMeta>
                        {e.payerId === me?.id ? "You" : e.payerName} paid
                        {e.categoryName ? ` · ${e.categoryName}` : ""}
                        {e.unitId && e.unitName
                          ? ` · ${formatUnitAmount(e.amountCents, e.unitName)}`
                          : e.currency !== detail?.group.currency && ` · ${fmtMoney(e.amountCents, e.currency)}`}
                      </RowMeta>
                    </span>
                    <span className="max-w-[45%] shrink-0 text-right">
                      <span className="tnum block text-body font-semibold">{e.unitId && e.unitName
                        ? formatUnitAmount(e.convertedCents, e.unitName)
                        : fmtMoney(e.convertedCents, detail?.group.currency ?? e.currency)}</span>
                      <span className={`block text-meta font-medium ${
                        me && e.payerId === me.id && e.convertedCents - myShare > 0
                          ? "text-owed"
                          : myShare > 0
                            ? "text-owe"
                            : "text-ink-faint"
                      }`}>
                        {me && e.payerId === me.id
                          ? `you lent ${e.unitId && e.unitName
                            ? formatUnitAmount(e.convertedCents - myShare, e.unitName)
                            : fmtMoney(e.convertedCents - myShare, detail?.group.currency ?? e.currency)}`
                          : myShare > 0
                            ? `your share ${e.unitId && e.unitName
                              ? formatUnitAmount(myShare, e.unitName)
                              : fmtMoney(myShare, detail?.group.currency ?? e.currency)}`
                            : "not involved"}
                      </span>
                    </span>
                  </button>
                  <div className="hidden shrink-0 items-center gap-0.5 sm:flex">
                    <IconButton size="sm" variant="accent" label={`Edit ${e.title}`} onClick={() => onEditExpense(e.id)}>
                      <Pencil className="h-4 w-4" />
                    </IconButton>
                    <IconButton size="sm" variant="danger" label={`Delete ${e.title}`} onClick={() => onDeleteExpense(e)}>
                      <Trash2 className="h-4 w-4" />
                    </IconButton>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {expenses && expenses.length > 0 && hasMoreExpenses && (
        <div className="p-3 text-center">
          <Button variant="secondary" onClick={onLoadMore}>
            Load more
          </Button>
        </div>
      )}
      </div>
    </Card>
  );
});

export default function GroupPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const groupId = Number(id);
  const router = useRouter();
  const me = useMe();
  const offline = useOffline();
  const [expenseLimit, setExpenseLimit] = useState(50);
  const [settlementLimit, setSettlementLimit] = useState(50);
  const [tab, setTab] = useState<Tab>("expenses");

  const [showFilters, setShowFilters] = useState(false);
  const { filters, setFilter, reset: resetFilters, active: filtersActive } =
    useFilters({ q: "", cat: "", payer: "", from: "", to: "" });
  const { data: categoriesData, reload: reloadCategories } = useApiData<{ categories: { id: number; name: string }[] }>(
    "/api/categories", 0, { sync: false, enabled: showFilters || Boolean(filters.cat) }
  );
  const {
    detail, expenses, insightExpenses, insightError, hasMoreExpenses, recurring, settlements, hasMoreSettlements,
    activity, refreshKey, loadError, loadDetail, reloadInsights, refreshAll, refreshBalancePreview, pollBalancePreview, detailSettled,
    refreshGroupBalanceMutation, refreshRecurring,
  } = useGroupPageData({ groupId, filters, expenseLimit, settlementLimit, insightsEnabled: tab === "insights",
    activityEnabled: tab === "activity", balancesEnabled: tab === "balances" });

  // modals
  const [expenseOpenGroup, setExpenseOpenGroup] = useState<number | null>(null);
  const expenseOpen = expenseOpenGroup === groupId;
  const [groupBalanceOpen, setGroupBalanceOpen] = useState(false);
  const [editingGroupBalance, setEditingGroupBalance] = useState<ExistingGroupBalance | null>(null);
  const [extraGroupBalancePage, setExtraGroupBalancePage] = useState<{
    groupId: number; changeCursor: number; balances: GroupBalanceSummary[]; hasMore: boolean;
  } | null>(null);
  const [loadingGroupBalances, setLoadingGroupBalances] = useState(false);
  const { data: groupBalancesData, error: groupBalancesError, settled: groupBalancesSettled,
    reloadFresh: reloadGroupBalancesFresh, reloadFreshCoalesced: pollGroupBalanceList } = useApiData<GroupBalancePage>(
    `/api/groups/${groupId}/group-balances?limit=50`, 0,
    { sync: false, enabled: tab === "balances" || groupBalanceOpen || Boolean(editingGroupBalance) });
  // Each tick asks for the group's content fingerprints and refetches only the
  // detail or list whose fingerprint differs from the one it was served with.
  // Responses carry a fingerprint no newer than their data, so a missed, failed,
  // or stale read is retried on the next tick. An open group-balance form keeps
  // reading the detail every tick for its live preview. While the first load of
  // the detail or list is still in flight, its tick result waits for that load
  // and refetches only if the loaded fingerprint differs.
  const versionCheck = useRef(false);
  const latest = useRef({ groupId, detail, detailSettled, list: groupBalancesData, listSettled: groupBalancesSettled });
  const deferred = useRef<{ groupId: number; detail?: { version: string; due: boolean }; list?: string }>({ groupId });
  useLayoutEffect(() => {
    latest.current = { groupId, detail, detailSettled, list: groupBalancesData, listSettled: groupBalancesSettled };
    const waiting = deferred.current;
    if (waiting.groupId !== groupId) { deferred.current = { groupId }; return; }
    if (waiting.detail && detailSettled) {
      if (waiting.detail.due || waiting.detail.version !== detail?.version) pollBalancePreview();
      waiting.detail = undefined;
    }
    if (waiting.list !== undefined && groupBalancesSettled) {
      if (waiting.list !== groupBalancesData?.version) pollGroupBalanceList();
      waiting.list = undefined;
    }
  }, [groupId, detail, detailSettled, groupBalancesData, groupBalancesSettled, pollBalancePreview, pollGroupBalanceList]);
  useSync((c, prev) => {
    if (groupBalanceOpen) pollBalancePreview();
    if (c.activityCursor !== prev.activityCursor &&
      (tab === "balances" || groupBalanceOpen || editingGroupBalance)) pollGroupBalanceList();
    if (versionCheck.current) return;
    versionCheck.current = true;
    const tickGroup = groupId;
    api<{ detail: string; list: string; recurringDue: boolean }>(`/api/groups/${tickGroup}/version`)
      .then((v) => {
        const now = latest.current;
        if (document.hidden || now.groupId !== tickGroup) return;
        if (!now.detailSettled) deferred.current.detail = { version: v.detail, due: v.recurringDue };
        else if (v.recurringDue || v.detail !== now.detail?.version) pollBalancePreview();
        if (!now.listSettled) deferred.current.list = v.list;
        else if (v.list !== now.list?.version) pollGroupBalanceList();
      })
      .catch(() => {
        if (document.hidden) return;
        pollBalancePreview();
        pollGroupBalanceList();
      })
      .finally(() => { versionCheck.current = false; });
  }, true);
  const observedBalanceChange = useRef<{ groupId: number; cursor: number } | null>(null);
  useEffect(() => {
    if (!groupBalancesData) return;
    const previous = observedBalanceChange.current;
    observedBalanceChange.current = { groupId, cursor: groupBalancesData.changeCursor };
    if (previous?.groupId === groupId && previous.cursor !== groupBalancesData.changeCursor) {
      refreshBalancePreview();
    }
  }, [groupId, groupBalancesData, refreshBalancePreview]);
  const activeExtraGroupBalancePage = extraGroupBalancePage?.groupId === groupId &&
    extraGroupBalancePage.changeCursor === groupBalancesData?.changeCursor ? extraGroupBalancePage : null;
  const [editing, setEditing] = useState<ExistingExpense | null>(null);
  const [settleOpen, setSettleOpen] = useState(false);
  const [settleUnit, setSettleUnit] = useState<{ id: number; name: string } | null>(null);
  const [settlePrefill, setSettlePrefill] = useState<{ payerId: number; recipientId: number; amountCents: number } | null>(null);
  const [settleStart, setSettleStart] = useState<{ payerId: number; recipientId: number } | null>(null);
  const [settleChooserOpen, setSettleChooserOpen] = useState(false);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [detailFocus, setDetailFocus] = useState<{ commentId: number | null; receiptId: number | null } | null>(null);
  const [unitFocusId, setUnitFocusId] = useState<number | null>(null);
  const [activityFocusId, setActivityFocusId] = useState<number | null>(null);
  const [chatFocusMessageId, setChatFocusMessageId] = useState<number | null>(null);
  const [detailFromHome, setDetailFromHome] = useState(false);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [recurringListOpen, setRecurringListOpen] = useState(false);
  const [editingRecurring, setEditingRecurring] = useState<ExistingRecurring | null>(null);
  const [editingSettlement, setEditingSettlement] = useState<Settlement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [memberQuery, setMemberQuery] = useState("");

  function copyInviteLink() {
    if (!detail) return;
    navigator.clipboard.writeText(`${window.location.origin}/signup?invite=${detail.group.inviteCode}`)
      .then(() => toast("Invite link copied. Anyone who opens it can join this group."))
      .catch(() => toast("Could not copy the invite link. Try again.", { tone: "error" }));
  }

  // Reset to the first page whenever the filters change.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setExpenseLimit(50);
  }, [filters]);

  const openGroupBalance = useCallback(async (id: number) => {
    try {
      const result = await api<{ balance: ExistingGroupBalance & { groupId: number } }>(`/api/group-balances/${id}`);
      if (result.balance.groupId !== groupId) {
        toast("Group balance not found", { tone: "error" });
        return;
      }
      setEditingGroupBalance(result.balance);
      setGroupBalanceOpen(true);
    } catch (e) {
      if (e instanceof ApiClientError && e.status === 404) {
        setExtraGroupBalancePage(null);
        reloadGroupBalancesFresh();
        refreshBalancePreview();
      }
      toast(e instanceof ApiClientError ? e.message : "Could not open group balance", { tone: "error" });
    }
  }, [groupId, refreshBalancePreview, reloadGroupBalancesFresh]);

  const openPayment = useCallback(async (id: number) => {
    try {
      const result = await api<{ settlements: Settlement[] }>(`/api/groups/${groupId}/settlements?id=${id}`);
      const settlement = result.settlements[0];
      if (!settlement) {
        toast("Payment not found", { tone: "error" });
        return;
      }
      setEditingSettlement(settlement);
    } catch {
      toast("Payment not found", { tone: "error" });
    }
  }, [groupId]);

  const openRecurringRule = useCallback(async (id: number) => {
    try {
      const result = await api<{ recurring: Recurring[] }>(`/api/groups/${groupId}/recurring`);
      const rule = result.recurring.find((entry) => entry.id === id);
      if (!rule) {
        toast("Recurring expense not found", { tone: "error" });
        return;
      }
      setEditingRecurring(recurringToExisting(rule));
    } catch {
      toast("Recurring expense not found", { tone: "error" });
    }
  }, [groupId]);

  const applyQuery = useCallback((searchParams: URLSearchParams) => {
    const target = parseGroupQuery(searchParams);
    const activityId = positiveRecordId(searchParams.get("activity"));
    if (target.addExpense) {
      // Deep links may request the add-expense modal.
      setEditing(null);
      setExpenseOpenGroup(groupId);
    }
    if (target.tab) {
      setTab(target.tab);
    }
    if (activityId) {
      setTab("activity");
      setActivityFocusId(activityId);
    }
    if (target.expenseId) {
      setDetailFocus({ commentId: target.commentId, receiptId: target.receiptId });
      setDetailFromHome(searchParams.get("from") === "home");
      setDetailId(target.expenseId);
    }
    if (target.messageId) {
      setChatFocusMessageId(target.messageId);
    }
    if (target.unitId) {
      setUnitFocusId(target.unitId);
    }
    // "Record a partial payment" from Home or a profile: the settle form with
    // who pays whom already set and the amount left to type.
    if (target.partialSettle) {
      setTab("balances");
      setSettleChooserOpen(false);
      setSettlePrefill(null);
      setSettleStart(target.partialSettle);
      setSettleOpen(true);
    }
    if (target.paymentId) {
      void openPayment(target.paymentId);
    }
    if (target.adjustmentId) {
      void openGroupBalance(target.adjustmentId);
    }
    if (target.recurringId) {
      void openRecurringRule(target.recurringId);
    }
    if (target.clearQuery) {
      window.history.replaceState(null, "", window.location.pathname);
    }
  }, [groupId, openGroupBalance, openPayment, openRecurringRule]);

  const openEdit = useCallback(async (expenseId: number) => {
    try {
      const r = await api<{ expense: NonNullable<typeof editing> }>(`/api/expenses/${expenseId}`);
      setEditing(r.expense);
      setExpenseOpenGroup(groupId);
    } catch (e) {
      // A 404 means another member deleted it — refresh the list to drop it.
      // Anything else is unexpected and should surface, not vanish.
      if (e instanceof ApiClientError) refreshAll();
      else throw e;
    }
  }, [groupId, refreshAll]);

  const openAddExpense = useCallback(() => {
    if (offline) return;
    setEditing(null);
    setExpenseOpenGroup(groupId);
  }, [groupId, offline]);

  const onFilterChange = useStableCallback((key: keyof GroupFilters, value: string) => setFilter(key)({ target: { value } }));
  const onResetFilters = useStableCallback(resetFilters);
  const onToggleFilters = useStableCallback(() => setShowFilters((value) => !value));
  const onLoadMoreExpenses = useStableCallback(() => setExpenseLimit((limit) => limit + 50));
  const onOpenRecurringList = useStableCallback(() => setRecurringListOpen(true));
  const onOpenExpense = useStableCallback((expenseId: number) => {
    setDetailFocus(null);
    setDetailFromHome(false);
    setDetailId(expenseId);
  });
  const onAddExpenseFromPanel = useStableCallback(() => {
    setEditing(null);
    setExpenseOpenGroup(groupId);
  });
  const onEditExpense = useStableCallback((expenseId: number) => { void openEdit(expenseId); });
  const onDeleteExpense = useStableCallback((expense: Expense) => { void deleteExpense(expense); });
  const onCopyInvite = useStableCallback(copyInviteLink);

  const editDraftChecked = useRef(false);
  useEffect(() => {
    if (editDraftChecked.current || !me || !detail) return;
    editDraftChecked.current = true;
    const draft = readExpenseDraft(me.id);
    const expenseId = draft?.mode === "edit" && draft.groupId === groupId ? draft.expenseId : undefined;
    if (expenseId) requestAnimationFrame(() => void openEdit(expenseId));
  }, [me, detail, groupId, openEdit]);

  const unitFocusHandled = useRef<number | null>(null);
  useEffect(() => {
    if (unitFocusId === null || tab !== "balances" || !detail) return;
    if (unitFocusHandled.current === unitFocusId) return;
    unitFocusHandled.current = unitFocusId;
    if (!detail.unitBalances.some((unit) => unit.unitId === unitFocusId)) {
      toast("Unit not found", { tone: "error" });
      return;
    }
    requestAnimationFrame(() => {
      document.getElementById(`group-unit-${unitFocusId}`)?.scrollIntoView({ block: "center" });
    });
  }, [unitFocusId, tab, detail]);

  const activityFocusHandled = useRef<number | null>(null);
  useEffect(() => {
    if (activityFocusId === null || tab !== "activity" || !activity) return;
    if (activityFocusHandled.current === activityFocusId) return;
    const element = document.getElementById(`group-activity-${activityFocusId}`);
    if (!element) return;
    activityFocusHandled.current = activityFocusId;
    requestAnimationFrame(() => {
      element.scrollIntoView({ block: "center" });
      element.focus({ preventScroll: true });
    });
  }, [activityFocusId, tab, activity]);

  async function loadMoreGroupBalances() {
    const firstPage = groupBalancesData;
    const last = activeExtraGroupBalancePage?.balances.at(-1) ?? firstPage?.balances.at(-1);
    if (!firstPage || !last || loadingGroupBalances) return;
    setLoadingGroupBalances(true);
    try {
      const next = await api<GroupBalancePage>(
        `/api/groups/${groupId}/group-balances?limit=50&before=${last.id}`);
      if (next.changeCursor !== firstPage.changeCursor) {
        setExtraGroupBalancePage(null);
        reloadGroupBalancesFresh();
        return;
      }
      setExtraGroupBalancePage({ groupId, changeCursor: firstPage.changeCursor,
        balances: [...(activeExtraGroupBalancePage?.balances ?? []), ...next.balances], hasMore: next.hasMore });
    } catch (e) {
      toast(e instanceof ApiClientError ? e.message : "Could not load group balances", { tone: "error" });
    } finally {
      setLoadingGroupBalances(false);
    }
  }

  function reloadGroupBalanceList() {
    setExtraGroupBalancePage(null);
    reloadGroupBalancesFresh();
  }

  function afterGroupBalanceMutation() {
    reloadGroupBalanceList();
    refreshGroupBalanceMutation();
  }

  // An edit gives the row a new version, but the save does not return it. Until
  // the list is read again, that row still carries the old one, and deleting it
  // would be refused as a conflicting change. Its Delete waits for the new row.
  const [editedGroupBalance, setEditedGroupBalance] = useState<{ id: number; list: GroupBalancePage | null } | null>(null);
  const groupBalanceUpdating = (id: number) =>
    editedGroupBalance?.id === id && editedGroupBalance.list === groupBalancesData;
  // Recorded payments carry a version the same way.
  const [editedPayment, setEditedPayment] = useState<{ id: number; list: Settlement[] | null } | null>(null);
  const paymentUpdating = (id: number) => editedPayment?.id === id && editedPayment.list === settlements;

  async function removeGroupBalance(row: GroupBalanceSummary) {
    if (!(await confirmAction({
      title: "Delete group balance?",
      message: `Delete “${row.title}”? Group debts will update. This does not record a payment.`,
      confirmLabel: "Delete group balance",
      danger: true,
    }))) return;
    try {
      await api(`/api/group-balances/${row.id}?expectedUpdatedAt=${encodeURIComponent(row.updatedAt)}`, { method: "DELETE" });
      patchReadCache<GroupBalancePage>(`/api/groups/${groupId}/group-balances?limit=50`, (current) => ({
        ...current,
        balances: current.balances.filter((item) => item.id !== row.id),
      }));
      afterGroupBalanceMutation();
      toast("Group balance deleted");
    } catch (e) {
      toast(e instanceof ApiClientError ? e.message : "Could not delete group balance", { tone: "error" });
    }
  }

  async function deleteExpense(expense: Pick<Expense, "id" | "title" | "amountCents" | "currency" | "unitId" | "unitName" | "updatedAt">) {
    if (!(await confirmAction({
      title: "Delete expense?",
      message: <>Delete <strong className="text-ink">{expense.title}</strong> ({expense.unitId && expense.unitName
        ? formatUnitAmount(expense.amountCents, expense.unitName)
        : fmtMoney(expense.amountCents, expense.currency)})? Balances will update for everyone. This can&apos;t be undone.</>,
      confirmLabel: "Delete expense",
      danger: true,
    }))) return;
    try {
      await api(`/api/expenses/${expense.id}?expectedUpdatedAt=${encodeURIComponent(expense.updatedAt)}`, { method: "DELETE" });
      forgetExpenseDetails(expense.id);
      patchReadCache<ExpenseResponse>(`/api/groups/${groupId}/expenses?${expenseQuery(filters, expenseLimit)}`, (current) => ({
        ...current,
        expenses: current.expenses.filter((item) => item.id !== expense.id),
      }));
      toast("Expense deleted");
      refreshAll();
    } catch (err) {
      // A concurrent edit (stale version → 400), a delete by another member (404),
      // or a network error must surface. After a refusal the cached details are
      // known to be out of date, so the next look shows the current record.
      if (err instanceof ApiClientError) refreshExpenseDetails(expense.id);
      toast(err instanceof ApiClientError ? err.message : "Could not delete this expense", { tone: "error" });
      refreshAll();
    }
  }

  async function stopRecurring(r: { id: number; title: string; updatedAt: string }) {
    if (!(await confirmAction({
      title: "Stop recurring expense?",
      message: `Stop “${r.title}”? Expenses it already added are kept.`,
      confirmLabel: "Stop recurring",
      danger: true,
    }))) return;
    try {
      await api(`/api/recurring/${r.id}?expectedUpdatedAt=${encodeURIComponent(r.updatedAt)}`, { method: "DELETE" });
      patchReadCache<{ recurring: Recurring[] }>(`/api/groups/${groupId}/recurring`, (current) => ({
        ...current,
        recurring: current.recurring.filter((rule) => rule.id !== r.id),
      }));
      toast("Recurring expense stopped");
      refreshRecurring();
      loadDetail();
    } catch (e) {
      toast(e instanceof ApiClientError ? e.message : "Could not stop the recurring expense", { tone: "error" });
    }
  }

  function editRecurring(r: Recurring) {
    setEditingRecurring({
      id: r.id, title: r.title, amountCents: r.amountCents, payerId: r.payerId,
      currency: r.currency, unitId: r.unitId, unitName: r.unitName,
      categoryId: r.categoryId, participantIds: r.participantIds,
      notes: r.notes, cadence: r.cadence as "weekly" | "monthly", nextDate: r.nextDate,
      anchorDay: r.anchorDay, active: r.active, updatedAt: r.updatedAt,
    });
  }

  async function deletePayment(s: Settlement) {
    if (!(await confirmAction({
      title: "Delete payment?",
      message: `Delete the recorded payment of ${s.unitId && s.unitName
        ? formatUnitAmount(s.amountCents, s.unitName)
        : fmtMoney(s.amountCents, s.currency)} from ${s.payerName} to ${s.recipientName}? Balances will update.`,
      confirmLabel: "Delete payment",
      danger: true,
    }))) return;
    try {
      await api(`/api/settlements/${s.id}?expectedUpdatedAt=${encodeURIComponent(s.updatedAt)}`, { method: "DELETE" });
      toast("Payment deleted");
      refreshAll();
    } catch (e) {
      toast(e instanceof ApiClientError ? e.message : "Could not delete the payment", { tone: "error" });
    }
  }

  const query = <Suspense fallback={null}><GroupQuery onQuery={applyQuery} /></Suspense>;

  if (loadError) {
    return (
      <AppShell title="Group">
        {query}
        <EmptyState title={loadError} action={<Link href="/groups"><Button variant="secondary">Back to groups</Button></Link>} />
      </AppShell>
    );
  }

  const memberName = (uid: number) =>
    detail?.members.find((m) => m.id === uid)?.displayName
    ?? detail?.unitPeople?.find((p) => p.userId === uid)?.displayName
    ?? "Someone";
  const visibleBalances = detail?.balances.filter((b) => {
    const q = memberQuery.trim().toLowerCase();
    return !q || b.displayName.toLowerCase().includes(q);
  }) ?? [];

  // Every section stays one tap away on every screen size; the least-used one goes last.
  const TABS: { key: Tab; label: string; icon: typeof Receipt }[] = [
    { key: "expenses", label: "Expenses", icon: Receipt },
    { key: "balances", label: "Balances", icon: Scale },
    { key: "chat", label: "Chat", icon: MessageSquare },
    { key: "activity", label: "Activity", icon: ScrollText },
    { key: "insights", label: "Insights", icon: PieChart },
  ];
  function moveTabFocus(event: React.KeyboardEvent<HTMLButtonElement>, key: Tab) {
    const index = TABS.findIndex((item) => item.key === key);
    let nextIndex = index;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    else return;
    event.preventDefault();
    const next = TABS[nextIndex].key;
    const tablist = event.currentTarget.closest('[role="tablist"]');
    setTab(next);
    requestAnimationFrame(() => tablist?.querySelector<HTMLButtonElement>(`[data-group-tab="${next}"]`)?.focus());
  }
  const canSettle = (detail?.members.length ?? 0) >= 2;
  const unitRows = detail?.unitBalances.flatMap((unit) => unit.reconcile ? unit.transfers : unit.obligations) ?? [];
  const openNets = detail?.unitBalances.flatMap((unit) => unit.reconcile ? unit.nets.filter((row) => row.netCents !== 0) : []) ?? [];
  const unitsOpen = unitRows.length > 0 || openNets.length > 0;
  const groupFullySettled = canSettle && detail != null && detail.balances.every((b) => b.netCents === 0) && !unitsOpen;
  const myUnitsOpen = unitRows.some((row) => row.from === me?.id || row.to === me?.id) || openNets.some((row) => row.userId === me?.id);
  const myGroupBalance = me && detail
    ? detail.balances.find((balance) => balance.userId === me.id)?.netCents ?? 0
    : 0;
  const mySuggestions = me && detail ? detail.suggestions.filter((s) => s.from === me.id || s.to === me.id) : [];
  const currency = detail?.group.currency ?? "USD";
  const headerBalance = describeGroupHeaderBalance({
    meId: me?.id ?? 0,
    myGroupBalance,
    currency,
    myUnitsOpen,
    mySuggestions,
    memberName,
    formatAmount: (cents) => fmtMoney(cents, currency),
  });
  const memberUnsettled: Record<number, { text: string; tone: "owe" | "owed" | "neutral" }> = {};
  if (detail) {
    for (const member of detail.members) {
      const parts: string[] = [];
      let tone: "owe" | "owed" | "neutral" = "neutral";
      const net = detail.balances.find((balance) => balance.userId === member.id)?.netCents ?? 0;
      if (net !== 0) {
        if (net < 0) {
          parts.push(`Owes ${fmtMoney(-net, detail.group.currency)}`);
          tone = "owe";
        } else {
          parts.push(`Is owed ${fmtMoney(net, detail.group.currency)}`);
          tone = "owed";
        }
      }
      for (const unit of detail.unitBalances) {
        const unitNet = unit.reconcile
          ? Math.abs(unit.nets.find((row) => row.userId === member.id)?.netCents ?? 0)
          : 0;
        const gross = unit.reconcile ? null : unit.gross.find((row) => row.userId === member.id);
        const quantities = unit.reconcile ? [unitNet] : [gross?.owesCents ?? 0, gross?.owedCents ?? 0];
        for (const quantity of quantities) {
          if (quantity <= 0) continue;
          const label = formatUnitAmount(quantity, unit.name);
          if (!parts.includes(label)) parts.push(label);
        }
      }
      if (parts.length > 0) memberUnsettled[member.id] = { text: `${parts.join(" + ")} — settle first`, tone };
    }
  }
  const openUnitLabels = detail?.unitBalances.flatMap((unit) => {
    const total = unit.reconcile
      ? unit.nets.reduce((sum, row) => sum + Math.max(row.netCents, 0), 0)
      : unit.obligations.reduce((sum, row) => sum + row.amountCents, 0);
    return total > 0 ? [formatUnitAmount(total, unit.name)] : [];
  }) ?? [];
  const myUnitDebts = me && detail
    ? describeGroupHeaderUnitBalances({
        meId: me.id,
        units: detail.unitBalances,
        memberName,
        formatAmount: (cents, unitName) => formatUnitAmount(cents, unitName),
      })
    : [];

  function openSettle() {
    setSettleUnit(null);
    // The suggested payments already know who pays whom and how much. With one,
    // open it ready to record; with several, let the user pick; with none, start blank.
    if (mySuggestions.length === 1) {
      const s = mySuggestions[0];
      setSettlePrefill({ payerId: s.from, recipientId: s.to, amountCents: s.amountCents });
      setSettleOpen(true);
    } else if (mySuggestions.length > 1) {
      setSettleChooserOpen(true);
    } else {
      setSettlePrefill(null);
      setSettleOpen(true);
    }
  }
  function settleCustom() {
    setSettleChooserOpen(false);
    setSettlePrefill(null);
    setSettleOpen(true);
  }

  function openUnitSettle(unit: { id: number; name: string }, from: number, to: number, amountCents: number) {
    setSettleUnit(unit);
    setSettlePrefill({ payerId: from, recipientId: to, amountCents });
    setSettleOpen(true);
  }

  const filterCount = [filters.cat, filters.payer, filters.from, filters.to].filter(Boolean).length;
  const hideExpenseTools = expenses !== null && expenses.length === 0;

  const suggestionText = (s: { from: number; to: number }) => (
    <>
      <Link href={`/people/${s.from}`} className="font-semibold hover:text-accent-dark hover:underline">{s.from === me?.id ? "You" : memberName(s.from)}</Link>
      {s.from === me?.id ? " pay " : " should pay "}
      <Link href={`/people/${s.to}`} className="font-semibold hover:text-accent-dark hover:underline">{s.to === me?.id ? "you" : memberName(s.to)}</Link>
    </>
  );

  return (
    <AppShell title={detail?.group.name ?? "Group"} onAddExpense={openAddExpense}>
      {query}
      <div className={tab === "chat"
        ? "flex min-h-0 flex-col max-md:h-[calc(100dvh-10.5rem-var(--safe-area-top)-var(--safe-area-bottom))] max-md:overflow-hidden md:flex-1"
        : "flex flex-col md:min-h-0 md:flex-1"}>
      <div className="@container mb-2.5 shrink-0">
        <section className={`group-context group-hue-${groupId % 6} lg:@min-[44rem]:grid lg:@min-[44rem]:grid-cols-[minmax(min(14rem,30%),1fr)_auto_minmax(9rem,auto)] lg:@min-[44rem]:items-center lg:@min-[44rem]:gap-x-4`} aria-label="Current group">
          <div className="flex items-center gap-1.5">
            {detail ? (
              <div className="min-w-0 flex-1">
                <GroupSwitcher
                  currentId={groupId}
                  currentName={detail.group.name}
                  currency={detail.group.currency}
                  memberCount={detail.members.length}
                />
              </div>
            ) : (
              <div className="min-w-0 flex-1">
                <div className="skeleton h-8 w-56" />
              </div>
            )}
            <Menu
              label="Group menu"
              trigger={
                <button type="button" aria-label="Group menu" className="group-context-control">
                  <MoreHorizontal className="h-5 w-5" />
                </button>
              }
            >
              {/* Items that need the loaded group stay disabled until it arrives,
                  instead of silently doing nothing on a fresh page. */}
              <MenuItem icon={<Copy className="h-4 w-4" />} onClick={copyInviteLink} disabled={!detail}>Copy invite link</MenuItem>
              <MenuItem icon={<RefreshCcw className="h-4 w-4" />} onClick={() => setRecurringListOpen(true)}>Recurring expenses</MenuItem>
              <MenuItem icon={<Download className="h-4 w-4" />} onClick={() => { window.location.href = `/api/groups/${groupId}/export`; }}>Export CSV</MenuItem>
              <MenuItem icon={<Settings className="h-4 w-4" />} onClick={() => setSettingsOpen(true)} disabled={!detail}>Group settings</MenuItem>
            </Menu>
          </div>

          {/* The balance and the action it justifies share one row until the header is
              wide enough, in rem, for one grid row; then `contents` hands both to the grid.
              Measuring the header in rem keeps large text on the stacked layout. */}
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 lg:@min-[44rem]:mt-0 lg:@min-[44rem]:contents">
            {detail ? (
              <div className="min-w-0">
                <p className="text-meta font-medium text-[var(--group-muted)]">Your balance</p>
                <p className={`tnum whitespace-nowrap text-amount font-bold tracking-tight lg:@min-[44rem]:whitespace-normal ${headerBalance.tone === "owe" ? "text-owe" : headerBalance.tone === "owed" ? "text-owed" : "text-ink"}`}>
                  {headerBalance.headline}
                </p>
                {headerBalance.breakdown && (
                  <p className="mt-0.5 text-meta font-medium text-[var(--group-muted)]">{headerBalance.breakdown}</p>
                )}
                {myUnitDebts.map((debt) => (
                  <p key={debt.text} className={`tnum mt-0.5 whitespace-nowrap text-meta font-medium ${debt.tone === "owe" ? "text-owe" : "text-owed"}`}>
                    {debt.text}
                  </p>
                ))}
              </div>
            ) : (
              <div className="skeleton h-12 w-44" />
            )}
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {detail?.group.aiExpenseChatEnabled && (
                <Link
                  prefetch={false}
                  href={`/chat?ai=${groupId}`}
                  onClick={(e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    void apiCached(`/api/groups/${groupId}/ai-chat`).catch(() => {});
                    void apiCached("/api/conversations").catch(() => {});
                  }}
                >
                  <Button className="shrink-0" variant="secondary">
                    <Sparkles className="h-4 w-4 text-accent" aria-hidden /> AI Assistant
                  </Button>
                </Link>
              )}
              {canSettle && (groupFullySettled ? (
                <>
                  <Button
                    className="shrink-0"
                    variant={tab === "insights" ? "secondary" : "primary"}
                    onClick={() => { setEditing(null); setExpenseOpenGroup(groupId); }}
                    disabled={offline}
                    title={offline ? "You're offline. Reconnect to add an expense." : undefined}
                  >
                    <Plus className="h-4 w-4" /> Add expense
                  </Button>
                  <Button
                    className="shrink-0"
                    variant="secondary"
                    onClick={openSettle}
                    disabled={offline}
                    title={offline ? "You're offline. Reconnect to record a payment." : undefined}
                  >
                    <HandCoins className="h-4 w-4" /> Record payment
                  </Button>
                </>
              ) : (
                <Button
                  className="shrink-0"
                  variant={tab === "insights" ? "secondary" : "primary"}
                  onClick={openSettle}
                  disabled={offline}
                  title={offline ? "You're offline. Reconnect to record a payment." : undefined}
                >
                  <HandCoins className="h-4 w-4" /> Record payment
                </Button>
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* Members rail (wide screens) — a nested sidebar instead of a full-width
          horizontal strip. Below lg it would squeeze the list, so member nets
          move into the Balances tab there, as on phones. */}
      <div className={`md:flex md:min-h-0 md:flex-1 md:gap-2.5 ${tab === "chat" ? "max-md:flex max-md:min-h-0 max-md:flex-1 max-md:flex-col" : ""}`}>
      <Card className="hidden self-start lg:flex lg:min-h-0 lg:w-64 lg:shrink-0 lg:flex-col">
        <CardHeader title="Members" meta={detail ? detail.members.length : undefined} />
        {detail && detail.balances.length > 8 && (
          <div className="border-b border-line p-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" />
              <Input
                value={memberQuery}
                onChange={(e) => setMemberQuery(e.target.value)}
                placeholder="Search members"
                aria-label="Search group members"
                className="!min-h-[var(--control-h-sm)] !py-1 pl-8"
              />
            </div>
          </div>
        )}
        <div className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
          {detail === null ? (
            <div className="space-y-2 p-3">
              {[...Array(4)].map((_, i) => <div key={i} className="skeleton h-8 w-full" />)}
            </div>
          ) : visibleBalances.length === 0 ? (
            <p className="px-3 py-3 text-body text-ink-faint">No members match.</p>
          ) : (
            <>
              <MemberNets balances={visibleBalances} units={detail.unitBalances} currency={detail.group.currency} meId={me?.id} compact />
              {detail.unitBalances.length > 0 && (
                <div className="border-t border-line">
                  <SectionLabel className="px-3 py-1.5">Units</SectionLabel>
                  <UnitNets units={detail.unitBalances} meId={me?.id} memberName={memberName} />
                </div>
              )}
            </>
          )}
        </div>
      </Card>

      <div className={`flex min-w-0 flex-col md:min-h-0 md:flex-1 ${tab === "chat" ? "max-md:min-h-0 max-md:flex-1" : ""}`}>
      <div role="tablist" aria-label="Group sections" className="mb-2.5 grid grid-cols-5 gap-0.5 rounded-2xl border border-line bg-card p-1 shadow-card sm:rounded-full md:shrink-0 max-md:shrink-0">
        {TABS.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            aria-controls="group-tab-panel"
            data-group-tab={key}
            tabIndex={tab === key ? 0 : -1}
            onPointerEnter={key === "balances" ? preloadGroupModules : undefined}
            onFocus={key === "balances" ? preloadGroupModules : undefined}
            onClick={() => setTab(key)}
            onKeyDown={(event) => moveTabFocus(event, key)}
            className={`flex min-h-[var(--control-h)] min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl px-0.5 py-1 text-meta transition-colors focus-visible:outline-none focus-visible:ring-[var(--focus-ring)] focus-visible:ring-accent-soft sm:flex-row sm:gap-1.5 sm:rounded-full sm:text-body ${
              tab === key ? "bg-accent-soft font-semibold text-accent-dark" : "font-medium text-ink-soft hover:bg-subtle hover:text-ink"
            }`}
          >
            <Icon className="h-4 w-4 shrink-0" aria-hidden />
            <span className="max-w-full truncate">{label}</span>
          </button>
        ))}
      </div>

      <div id="group-tab-panel" role="tabpanel" aria-label={`${TABS.find(({ key }) => key === tab)?.label} section`} className={`md:min-h-0 md:flex-1 md:overflow-hidden ${tab === "chat" ? "max-md:flex max-md:min-h-0 max-md:flex-1 max-md:flex-col" : ""}`}>
      {tab === "expenses" && (
        <ExpensesPanel
          expenses={expenses}
          hasMoreExpenses={hasMoreExpenses}
          detail={detail}
          me={me}
          filters={filters}
          filtersActive={filtersActive}
          filterCount={filterCount}
          showFilters={showFilters}
          categories={categoriesData?.categories ?? null}
          recurringCount={recurring.length}
          hideExpenseTools={hideExpenseTools}
          onFilterChange={onFilterChange}
          onResetFilters={onResetFilters}
          onToggleFilters={onToggleFilters}
          onOpenRecurring={onOpenRecurringList}
          onLoadMore={onLoadMoreExpenses}
          onOpenExpense={onOpenExpense}
          onAddExpense={onAddExpenseFromPanel}
          onEditExpense={onEditExpense}
          onDeleteExpense={onDeleteExpense}
          onCopyInvite={onCopyInvite}
        />
      )}

      {tab === "insights" && (
        <div className="pb-44 md:h-full md:overflow-y-auto md:pb-24">
          {insightExpenses === null && !insightError && (
            <div role="status" className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              <span className="sr-only">Loading insights…</span>
              {[...Array(3)].map((_, index) => <Card key={index} className="p-4"><div className="skeleton h-40 w-full" /></Card>)}
            </div>
          )}
          {insightError && (
            <Card className="p-4">
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-body text-danger">
                <p>{insightError}</p>
                <Button variant="secondary" onClick={reloadInsights}>Try again</Button>
              </div>
            </Card>
          )}
          {insightExpenses && insightExpenses.length > 0 && detail && (
            <SpendCharts expenses={insightExpenses} currency={detail.group.currency} />
          )}
          {insightExpenses?.length === 0 && (
            <Card><EmptyState icon={<PieChart className="h-6 w-6" />} title="No insights yet" hint="Add a few expenses to see spending by category, over time, and by person." /></Card>
          )}
          {detail && (
            <Card className="mt-3">
              <CardHeader title="Recurring" meta={recurring.length > 0 ? recurring.length : undefined} />
              {recurring.length === 0 ? (
                <p className="px-4 py-3 text-body text-ink-faint">No recurring expenses. Rent, subscriptions, and bills can repeat weekly or monthly.</p>
              ) : (
                <RecurringRows recurring={recurring} onEdit={editRecurring} onStop={stopRecurring} />
              )}
              <div className="border-t border-line p-3">
                <Button className="w-full" onClick={() => setRecurringOpen(true)}>
                  <CalendarPlus className="h-4 w-4" aria-hidden /> Add recurring expense
                </Button>
              </div>
            </Card>
          )}
        </div>
      )}

      {tab === "balances" && detail && (
        <div className="space-y-2.5 md:h-full md:overflow-y-auto">
        <Card>
          <CardHeader title="Who owes whom" meta={detail.group.currency} />
          {detail.suggestions.length === 0 ? (
            unitsOpen
              ? <EmptyState icon={<Scale className="h-6 w-6" />} title="No money owed" hint="Unit balances are listed below." />
              : <EmptyState icon={<Scale className="h-6 w-6" />} title="All settled up" hint="Nobody owes anything in this group right now." />
          ) : (
            <ul className="divide-y divide-line">
              {detail.suggestions.map((s, i) => {
                const mine = me?.id === s.from || me?.id === s.to;
                return (
                  <li key={i} className="flex min-h-[var(--row-h)] flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5">
                    <Avatar name={memberName(s.from)} size="sm" />
                    <span className="min-w-[8rem] flex-1 text-body">{suggestionText(s)}</span>
                    <span className={`tnum shrink-0 text-row font-semibold ${s.from === me?.id ? "text-owe" : s.to === me?.id ? "text-owed" : ""}`}>{fmtMoney(s.amountCents, detail.group.currency)}</span>
                    {mine && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        className="ml-auto"
                        onClick={() => {
                          setSettlePrefill({ payerId: s.from, recipientId: s.to, amountCents: s.amountCents });
                          setSettleOpen(true);
                        }}
                        aria-label={`Record payment: ${memberName(s.from)} pays ${memberName(s.to)}`}
                      >
                        <HandCoins className="h-4 w-4" /> Record {fmtMoney(s.amountCents, detail.group.currency)}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        {detail.unitBalances.map((unit) => {
          const rows = unit.reconcile ? unit.transfers : unit.obligations;
          const formerOpen = unit.reconcile && unit.nets.reduce((sum, row) => sum + row.netCents, 0) !== 0;
          const formerNote = `Some ${unit.name} is still open with someone who left. Turn off \u201cSimplify unit balances\u201d in group settings to record it.`;
          return (
            <div
              key={unit.unitId}
              id={`group-unit-${unit.unitId}`}
              className={unitFocusId === unit.unitId ? "rounded-xl ring-2 ring-accent" : undefined}
            >
            <Card>
              <CardHeader title={unit.name.charAt(0).toUpperCase() + unit.name.slice(1)} meta={unit.reconcile ? "Custom unit · simplified" : "Custom unit"} />
              {formerOpen && rows.length > 0 && <p className="px-4 pt-3 text-body text-ink-faint">{formerNote}</p>}
              {rows.length === 0 ? (
                <p className="px-4 py-3 text-body text-ink-faint">{formerOpen ? formerNote : `Nobody owes any ${unit.name}.`}</p>
              ) : (
                <ul className="divide-y divide-line">
                  {rows.map((row) => {
                    const mine = me?.id === row.from || me?.id === row.to;
                    return (
                      <li key={`${row.from}:${row.to}`} className="flex min-h-[var(--row-h)] flex-wrap items-center gap-x-3 gap-y-1 px-4 py-1.5">
                        <Avatar name={memberName(row.from)} size="sm" />
                        <span className="min-w-[8rem] flex-1 text-body">{suggestionText(row)}</span>
                        <span className={`tnum shrink-0 text-row font-semibold ${row.from === me?.id ? "text-owe" : row.to === me?.id ? "text-owed" : ""}`}>
                          {formatUnitAmount(row.amountCents, unit.name)}
                        </span>
                        {mine && (
                          <Button
                            size="sm"
                            variant="secondary"
                            className="ml-auto"
                            onClick={() => openUnitSettle({ id: unit.unitId, name: unit.name }, row.from, row.to, row.amountCents)}
                            aria-label={`Record ${unit.name} payment: ${memberName(row.from)} pays ${memberName(row.to)}`}
                          >
                            <HandCoins className="h-4 w-4" /> Record {formatUnitAmount(row.amountCents, unit.name)}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>
            </div>
          );
        })}

        {/* Below lg there is no members rail, so each member's net lives here. */}
        <Card className="lg:hidden">
          <CardHeader title="Member balances" meta={detail.members.length} />
          <MemberNets balances={detail.balances} units={detail.unitBalances} currency={detail.group.currency} meId={me?.id} />
        </Card>

        <Card>
          <CardHeader title="Group balances" action={
            <Button size="sm" variant="ghost" onPointerEnter={preloadGroupModules} onFocus={preloadGroupModules} onClick={() => {
              setEditingGroupBalance(null); setGroupBalanceOpen(true);
            }}>
              <Plus className="h-4 w-4" /> Add group balance
            </Button>
          } />
          {groupBalancesError ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-body text-danger">
              <p>{groupBalancesError}</p>
              <Button variant="secondary" onClick={reloadGroupBalanceList}>Try again</Button>
            </div>
          ) : groupBalancesData === null ? (
            <div className="space-y-2 p-3"><div className="skeleton h-10 w-full" /></div>
          ) : groupBalancesData.balances.length === 0 ? (
            <p className="px-4 py-3 text-body text-ink-faint">No group balances yet. Add obligations without recording a payment.</p>
          ) : <>
            <ul className="divide-y divide-line">
              {[...groupBalancesData.balances, ...(activeExtraGroupBalancePage?.balances ?? [])].map((row) => {
                const updating = groupBalanceUpdating(row.id);
                return <li key={row.id} aria-busy={updating} className="flex min-h-[var(--row-h)] items-center gap-2 px-4 py-1.5">
                <button type="button" onClick={() => openGroupBalance(row.id)} onPointerEnter={preloadGroupModules} onFocus={preloadGroupModules} className="min-h-[var(--control-h)] min-w-0 flex-1 truncate rounded-lg text-left text-row font-medium hover:text-accent-dark">
                  {row.title}
                </button>
                {updating
                  ? <span role="status" className="shrink-0 text-meta text-ink-faint">Updating…</span>
                  : <span className="tnum shrink-0 text-body font-semibold">{fmtMoney(row.amountCents, detail.group.currency)}</span>}
                <IconButton size="sm" variant="accent" label={`Edit ${row.title}`} onClick={() => openGroupBalance(row.id)}><Pencil className="h-4 w-4" /></IconButton>
                <IconButton size="sm" variant="danger" label={`Delete ${row.title}`} disabled={updating} onClick={() => removeGroupBalance(row)}><Trash2 className="h-4 w-4" /></IconButton>
              </li>;
              })}
            </ul>
            {(activeExtraGroupBalancePage?.hasMore ?? groupBalancesData.hasMore) && <div className="border-t border-line p-3 text-center"><Button variant="secondary" busy={loadingGroupBalances} onClick={loadMoreGroupBalances}>Load more</Button></div>}
          </>}
        </Card>

        <Card>
          <CardHeader title="Recorded payments" />
          {settlements === null ? (
            <div className="space-y-2 p-3">{[...Array(2)].map((_, i) => <div key={i} className="skeleton h-10 w-full" />)}</div>
          ) : settlements.length === 0 ? (
            <p className="px-4 py-3 text-body text-ink-faint">No payments recorded yet. When someone settles up offline, record it here so balances stay accurate.</p>
          ) : (
            <ul className="divide-y divide-line">
              {settlements.map((s) => {
                const updating = paymentUpdating(s.id);
                const involved = s.payerId === me?.id || s.recipientId === me?.id;
                const sign = s.payerId === me?.id ? "−" : s.recipientId === me?.id ? "+" : "";
                return (
                <li key={s.id} aria-busy={updating} className="flex min-h-[var(--row-h)] items-center gap-2 px-4 py-1.5">
                  <HandCoins className="h-4 w-4 shrink-0 text-owed" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-body">
                      <Link href={`/people/${s.payerId}`} className="font-semibold hover:text-accent-dark hover:underline">{s.payerId === me?.id ? "You" : s.payerName}</Link>{" "}
                      paid{" "}
                      <Link href={`/people/${s.recipientId}`} className="font-semibold hover:text-accent-dark hover:underline">{s.recipientId === me?.id ? "you" : s.recipientName}</Link>
                    </span>
                    <RowMeta>
                      {fmtDate(s.date)}
                      {s.note ? ` · ${s.note}` : ""}
                      {!s.unitId && s.currency !== detail.group.currency ? ` · ${fmtMoney(s.amountCents, s.currency)}` : ""}
                    </RowMeta>
                  </span>
                  {updating
                    ? <span role="status" className="shrink-0 text-meta text-ink-faint">Updating…</span>
                    : s.unitId && s.unitName
                      ? <span className={`tnum text-body font-semibold shrink-0 ${involved ? "text-owed" : "text-ink"}`}>{sign}{formatUnitAmount(s.amountCents, s.unitName)}</span>
                      : <span className={`tnum shrink-0 text-body font-semibold ${involved ? "text-owed" : "text-ink"}`}>{sign}{fmtMoney(s.amountCents, s.currency)}</span>}
                  <IconButton size="sm" variant="accent" label="Edit payment" onClick={() => setEditingSettlement(s)}>
                    <Pencil className="h-4 w-4" />
                  </IconButton>
                  <IconButton size="sm" variant="danger" label="Delete payment" disabled={updating} onClick={() => deletePayment(s)}>
                    <Trash2 className="h-4 w-4" />
                  </IconButton>
                </li>
                );
              })}
            </ul>
          )}
          {settlements && settlements.length > 0 && hasMoreSettlements && (
            <div className="border-t border-line p-3 text-center">
              <Button variant="secondary" onClick={() => setSettlementLimit((l) => l + 50)}>Load more</Button>
            </div>
          )}
        </Card>
        </div>
      )}

      {tab === "chat" && me && (
        <Card className="flex h-[calc(100dvh-12.5rem)] flex-col md:h-[calc(100dvh-14rem)] md:min-h-0 max-md:h-auto max-md:min-h-0 max-md:flex-1">
          <ChatPane
            endpoint={`/api/groups/${groupId}/messages`}
            meId={me.id}
            refreshKey={refreshKey}
            emptyHint="No messages yet. Say hi or hash out that bill."
            readScope={`msg:group:${groupId}`}
            focusMessageId={chatFocusMessageId}
            fill
          />
        </Card>
      )}

      {tab === "activity" && (
        <Card className="md:flex md:h-full md:min-h-0 md:flex-col">
          <CardHeader title="Activity log" />
          <div className="md:min-h-0 md:flex-1 md:overflow-y-auto">
          {activity === null ? (
            <div className="space-y-2 p-3">{[...Array(4)].map((_, i) => <div key={i} className="skeleton h-8 w-full" />)}</div>
          ) : activity.length === 0 ? (
            <EmptyState icon={<ScrollText className="h-6 w-6" />} title="No activity yet" />
          ) : (
            <ul className="divide-y divide-line">
              {activity.map((a) => {
                const expenseId = (a as typeof a & { expenseId?: number | null }).expenseId;
                const focused = a.id === activityFocusId;
                return (
                  <li
                    key={a.id}
                    id={`group-activity-${a.id}`}
                    tabIndex={focused ? -1 : undefined}
                    className={`focus-visible:outline-none ${focused ? TARGET_ROW_CLASS : ""}`}
                  >
                    {expenseId ? (
                      <Link
                        prefetch={false}
                        href={`/groups/${groupId}?expense=${expenseId}`}
                        className="flex w-full items-start gap-3 px-4 py-2 text-left transition-colors hover:bg-subtle/60 focus-visible:outline-none focus-visible:ring-[var(--focus-ring)] focus-visible:ring-accent-soft"
                      >
                        <ActivityIcon type={a.type} />
                        <span className="min-w-0 flex-1">
                          <ActivitySummary activity={a} meId={me?.id} meName={me?.displayName} />
                          <RowMeta>{fmtTime(a.createdAt)}</RowMeta>
                        </span>
                        <ChevronRight className="h-4 w-4 shrink-0 self-center text-ink-faint" aria-hidden />
                      </Link>
                    ) : (
                      <div className="flex items-start gap-3 px-4 py-2">
                        <ActivityIcon type={a.type} />
                        <div className="min-w-0 flex-1">
                          <ActivitySummary activity={a} meId={me?.id} meName={me?.displayName} />
                          <RowMeta>{fmtTime(a.createdAt)}</RowMeta>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          </div>
        </Card>
      )}
      </div>
      </div>
      </div>
      </div>

      <Modal open={settleChooserOpen} onClose={() => setSettleChooserOpen(false)} title="Record payment">
        <p className="mb-1 text-body text-ink-soft">
          {mySuggestions.length === 2
            ? `Record both payments to clear your ${fmtMoney(Math.abs(myGroupBalance), currency)} balance in ${detail?.group.name ?? "this group"}. Each button records only that payment.`
            : mySuggestions.length > 2
              ? `Record all ${mySuggestions.length} payments to clear your ${fmtMoney(Math.abs(myGroupBalance), currency)} balance in ${detail?.group.name ?? "this group"}. Each button records only that payment.`
              : `This payment clears your balance in ${detail?.group.name ?? "this group"}.`}
        </p>
        <p className="mb-3 text-meta text-ink-faint">Records a payment made outside Splitsies. No money moves.</p>
        <ul className="divide-y divide-line rounded-xl border border-line">
          {mySuggestions.map((s, i) => {
            const amount = fmtMoney(s.amountCents, currency);
            const remainingAfterRow = groupBalanceAfterRow(myGroupBalance, s.from, me?.id ?? 0, s.amountCents);
            return (
              <li key={i} className="grid min-h-[var(--row-h)] grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 px-3 py-1.5">
                <span className="min-w-0 text-body">
                  {suggestionText(s)}
                  {mySuggestions.length > 1 && myGroupBalance !== 0 && remainingAfterRow !== 0 && (
                    <span className="mt-0.5 block text-meta text-ink-faint">
                      Leaves {fmtMoney(Math.abs(remainingAfterRow), currency)} {remainingAfterRow < 0 ? "owed" : "owed to you"} in {detail?.group.name ?? "group"}
                    </span>
                  )}
                </span>
                <span className={`text-right tabular-nums text-row font-semibold ${s.from === me?.id ? "text-owe" : "text-owed"}`}>{amount}</span>
                <Button
                  size="sm"
                  variant={i === 0 ? "primary" : "secondary"}
                  className="min-w-[8.5rem] justify-center"
                  onClick={() => {
                    setSettleChooserOpen(false);
                    setSettlePrefill({ payerId: s.from, recipientId: s.to, amountCents: s.amountCents });
                    setSettleOpen(true);
                  }}
                  aria-label={s.from === me?.id
                    ? `Record ${amount} payment to ${memberName(s.to)}`
                    : `Record ${amount} payment from ${memberName(s.from)}`}
                >
                  Record payment
                </Button>
              </li>
            );
          })}
        </ul>
        <button type="button" onClick={settleCustom} className="mt-2 inline-flex min-h-[var(--control-h-sm)] items-center rounded-lg px-1 text-body font-medium text-accent hover:bg-accent-soft">
          Record a different payment
        </button>
      </Modal>

      {/* The group's repeating expenses, managed next to the list they add to. */}
      <Modal
        open={recurringListOpen}
        onClose={() => setRecurringListOpen(false)}
        title="Recurring expenses"
        footer={<Button onClick={() => setRecurringOpen(true)}><Plus className="h-4 w-4" /> Add recurring</Button>}
      >
        {recurring.length === 0 ? (
          <p className="text-body text-ink-faint">No recurring expenses. Rent, subscriptions, and bills can repeat weekly or monthly.</p>
        ) : (
          <RecurringRows recurring={recurring} onEdit={editRecurring} onStop={stopRecurring} className="rounded-xl border border-line" />
        )}
      </Modal>

      {/* Modals */}
      {expenseOpen && (
        <ExpenseForm
          groupId={groupId}
          groupName={detail?.group.name ?? ""}
          groupCurrency={detail?.group.currency ?? ""}
          members={detail?.members ?? []}
          meId={me?.id ?? 0}
          existing={editing}
          open={expenseOpen}
          onClose={() => setExpenseOpenGroup(null)}
          onSaved={editing ? refreshAll : refreshBalancePreview}
          onCategoryAdded={reloadCategories}
          units={detail?.units ?? []}
          onUnitAdded={loadDetail}
          returnFocusId="add-expense-trigger"
          dataLoading={!detail || !me}
          dataError={!detail ? loadError : null}
          onRetryData={loadDetail}
        />
      )}
      {detail && me && (
        <>
          {groupBalanceOpen && (
            <GroupBalanceForm
              groupId={groupId} groupName={detail.group.name} currency={detail.group.currency}
              members={detail.members} meId={me.id} balances={detail.balances}
              openUnitLabels={openUnitLabels}
              balanceListCursor={groupBalancesData?.changeCursor ?? null}
              existing={editingGroupBalance} open={groupBalanceOpen}
              onClose={() => setGroupBalanceOpen(false)}
              onSaved={() => {
                if (editingGroupBalance) setEditedGroupBalance({ id: editingGroupBalance.id, list: groupBalancesData });
                afterGroupBalanceMutation();
              }}
              onRefresh={() => { reloadGroupBalanceList(); refreshBalancePreview(); }}
            />
          )}
          {settleOpen && (
            <SettleModal
              open={settleOpen}
              onClose={() => { setSettleOpen(false); setSettleStart(null); setSettleUnit(null); }}
              onSaved={refreshAll}
              groupId={groupId}
              groupName={detail.group.name}
              members={detail.members}
              people={settleUnit && !detail.group.autoReconcileUnits
                ? (detail.unitPeople ?? []).map((p) => ({ id: p.userId, displayName: p.displayName }))
                : undefined}
              meId={me.id}
              defaultCurrency={detail.group.currency}
              prefill={settlePrefill}
              start={settleStart}
              unit={settleUnit}
              onCustom={settleCustom}
            />
          )}
          {!!editingSettlement && (
            <SettleModal
              open={!!editingSettlement}
              onClose={() => setEditingSettlement(null)}
              onSaved={() => {
                if (editingSettlement) setEditedPayment({ id: editingSettlement.id, list: settlements });
                refreshAll();
              }}
              groupId={groupId}
              groupName={detail.group.name}
              members={detail.members}
              people={editingSettlement?.unitId && !detail.group.autoReconcileUnits
                ? (detail.unitPeople ?? []).map((p) => ({ id: p.userId, displayName: p.displayName }))
                : undefined}
              meId={me.id}
              defaultCurrency={detail.group.currency}
              existing={editingSettlement}
            />
          )}
          {(recurringOpen || !!editingRecurring) && (
            <RecurringModal
              open={recurringOpen || !!editingRecurring}
              onClose={() => { setRecurringOpen(false); setEditingRecurring(null); }}
              onSaved={(saved) => { if (!saved) refreshRecurring(); loadDetail(); }}
              groupId={groupId}
              members={detail.members}
              meId={me.id}
              defaultCurrency={detail.group.currency}
              existing={editingRecurring}
              units={detail.units}
            />
          )}
          {settingsOpen && (
            <GroupSettingsModal
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              group={{ id: groupId, name: detail.group.name, createdBy: detail.group.createdBy }}
              members={detail.members}
              meId={me.id}
              units={detail.units}
              unsettled={memberUnsettled}
              autoReconcileUnits={detail.group.autoReconcileUnits}
              onChanged={() => { loadDetail(true); }}
              onGone={() => router.push("/groups")}
            />
          )}
        </>
      )}

      {me && detailId !== null && (
        <ExpenseDetailModal
          expenseId={detailId}
          meId={me.id}
          open={detailId !== null}
          focusCommentId={detailFocus?.commentId ?? null}
          focusReceiptId={detailFocus?.receiptId ?? null}
          onClose={() => {
            setDetailFocus(null);
            setDetailId(null);
            if (detailFromHome) {
              setDetailFromHome(false);
              router.push("/");
            }
          }}
          onEdit={(eid) => { setDetailFocus(null); setDetailId(null); setDetailFromHome(false); openEdit(eid); }}
          onDelete={(expense) => {
            setDetailFocus(null);
            setDetailId(null);
            setDetailFromHome(false);
            void deleteExpense(expense);
          }}
        />
      )}
    </AppShell>
  );
}

function RecurringRows({ recurring, onEdit, onStop, className = "" }: {
  recurring: Recurring[];
  onEdit: (r: Recurring) => void;
  onStop: (r: Recurring) => void;
  className?: string;
}) {
  return (
    <ul className={`divide-y divide-line ${className}`}>
      {recurring.map((r) => {
        const amount = r.unitId && r.unitName
          ? formatUnitAmount(r.amountCents, r.unitName)
          : fmtMoney(r.amountCents, r.currency);
        const meta = `${r.cadence === "weekly" ? "Weekly" : "Monthly"} · next ${fmtDate(r.nextDate)} · ${r.payerName} pays`;
        return (
          <li key={r.id} className="px-3 py-2">
            <div className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-dark">
                <RefreshCcw className="h-4 w-4" aria-hidden />
              </span>
              <RowTitle className="min-w-0 flex-1 !font-semibold text-ink">{r.title}</RowTitle>
              <span className="tnum shrink-0 text-body font-semibold text-ink">{amount}</span>
            </div>
            <span className="mt-1 block truncate whitespace-nowrap pl-11 text-meta text-ink-faint">{meta}</span>
            <div className="mt-1 flex items-center justify-end gap-0.5">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onEdit(r)}
                aria-label={`Edit ${r.title}`}
                className="!px-2 !text-accent hover:bg-accent-soft hover:!text-accent-dark"
              >
                <Pencil className="h-3.5 w-3.5" /> Edit
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onStop(r)}
                aria-label={`Stop ${r.title}`}
                className="!px-2 !text-owe hover:bg-owe-soft hover:!text-owe"
              >
                <CircleStop className="h-3.5 w-3.5" /> Stop
              </Button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** Each member's net in the group: sign, word for screen readers, and color. */
function MemberNets({ balances, units, currency, meId, compact = false }: {
  balances: { userId: number; displayName: string; netCents: number }[];
  units: {
    name: string;
    reconcile: boolean;
    nets?: { userId: number; netCents: number }[];
    transfers: { from: number; to: number; amountCents: number }[];
    obligations: { from: number; to: number; amountCents: number }[];
  }[];
  currency: string;
  meId?: number;
  compact?: boolean;
}) {
  return (
    <ul className="divide-y divide-line">
      {balances.map((b) => {
        const unitOpen = units.some((unit) => {
          const rows = unit.reconcile ? unit.transfers : unit.obligations;
          return rows.some((row) => row.from === b.userId || row.to === b.userId)
            || (unit.reconcile && (unit.nets ?? []).some((row) => row.userId === b.userId && row.netCents !== 0));
        });
        const settled = b.netCents === 0 && !unitOpen;
        const unitParts: { text: string; tone: "text-owe" | "text-owed" }[] = [];
        if (b.netCents === 0 && unitOpen) {
          for (const unit of units) {
            if (unit.reconcile) {
              const net = (unit.nets ?? []).find((row) => row.userId === b.userId)?.netCents ?? 0;
              if (net < 0) unitParts.push({ text: `owes ${formatUnitAmount(-net, unit.name)}`, tone: "text-owe" });
              else if (net > 0) unitParts.push({ text: `owed ${formatUnitAmount(net, unit.name)}`, tone: "text-owed" });
            } else {
              const owesCents = unit.obligations
                .filter((row) => row.from === b.userId)
                .reduce((sum, row) => sum + row.amountCents, 0);
              const owedCents = unit.obligations
                .filter((row) => row.to === b.userId)
                .reduce((sum, row) => sum + row.amountCents, 0);
              if (owesCents > 0) unitParts.push({ text: `owes ${formatUnitAmount(owesCents, unit.name)}`, tone: "text-owe" });
              if (owedCents > 0) unitParts.push({ text: `owed ${formatUnitAmount(owedCents, unit.name)}`, tone: "text-owed" });
            }
          }
        }
        return (
        <li key={b.userId}>
          <Link href={`/people/${b.userId}`} className={`flex min-h-[var(--control-h)] items-center gap-2 hover:bg-subtle ${compact ? "px-3 py-1" : "px-4 py-1.5"}`}>
            <Avatar name={b.displayName} size="sm" />
            <span className={`min-w-0 flex-1 truncate font-medium ${compact ? "text-body" : "text-row"}`} title={b.displayName}>
              {b.displayName}
            </span>
            {b.userId === meId && <span className="shrink-0 text-meta text-ink-faint">(you)</span>}
            <span className="tnum shrink-0 text-body font-semibold">
              {settled ? (
                <span className="font-normal text-ink-faint">settled</span>
              ) : b.netCents === 0 ? (
                <span className="font-normal">
                  {unitParts.map((part, index) => (
                    <span key={`${part.tone}-${index}`} className={part.tone}>{index > 0 ? " · " : ""}{part.text}</span>
                  ))}
                </span>
              ) : (
                <>
                  <span className="sr-only">{b.netCents > 0 ? "is owed " : "owes "}</span>
                  <Money cents={b.netCents} currency={currency} signed />
                </>
              )}
            </span>
          </Link>
        </li>
        );
      })}
    </ul>
  );
}

function UnitNets({ units, meId, memberName }: {
  units: {
    unitId: number; name: string; reconcile: boolean;
    nets: { userId: number; netCents: number }[];
    gross: { userId: number; owesCents: number; owedCents: number }[];
    transfers: { from: number; to: number; amountCents: number }[];
    obligations: { from: number; to: number; amountCents: number }[];
  }[];
  meId?: number;
  memberName: (id: number) => string;
}) {
  return (
    <ul className="divide-y divide-line">
      {units.map((unit) => {
        const netCents = unit.nets.find((row) => row.userId === meId)?.netCents ?? 0;
        const gross = unit.gross.find((row) => row.userId === meId);
        const owesCents = gross?.owesCents ?? 0;
        const owedCents = gross?.owedCents ?? 0;
        const openRows = unit.reconcile ? unit.transfers : unit.obligations;
        const mine = meId === undefined ? [] : openRows.filter((row) => row.from === meId || row.to === meId);
        const oweRows = mine.filter((row) => row.from === meId);
        const owedRows = mine.filter((row) => row.to === meId);
        const oweAmount = unit.reconcile ? Math.max(0, -netCents) : owesCents;
        const owedAmount = unit.reconcile ? Math.max(0, netCents) : owedCents;
        const part = (amount: number, rows: typeof mine, direction: "owe" | "owed") => {
          if (amount <= 0) return null;
          const names = [...new Set(rows.map((row) => row.from === meId ? row.to : row.from))].map(memberName);
          if (names.length === 1) {
            return direction === "owe"
              ? { text: `You owe ${names[0]} ${formatUnitAmount(amount, unit.name)}`, tone: "text-owe" }
              : { text: `${names[0]} owes you ${formatUnitAmount(amount, unit.name)}`, tone: "text-owed" };
          }
          return direction === "owe"
            ? { text: `You owe ${formatUnitAmount(amount, unit.name)}`, tone: "text-owe" }
            : { text: `Owed ${formatUnitAmount(amount, unit.name)}`, tone: "text-owed" };
        };
        const parts = [part(oweAmount, oweRows, "owe"), part(owedAmount, owedRows, "owed")];
        const shown = parts.filter((part): part is { text: string; tone: string } => part !== null);
        const settled = openRows.length === 0 && shown.length === 0;
        const even = openRows.length > 0 && shown.length === 0;
        return (
          <li key={unit.unitId} className="flex min-h-[var(--control-h-sm)] flex-wrap items-center gap-x-2 px-3 py-1 text-body">
            <span className="min-w-[5rem] flex-1 truncate font-medium" title={unit.name}>{unit.name}</span>
            <span className="tnum ml-auto min-w-0 text-right font-semibold">
              {settled
                ? <span className="text-ink-faint">settled</span>
                : even
                  ? <span className="text-ink-faint">you&rsquo;re even</span>
                : shown.map((part, index) => (
                  <span key={part.text} className={part.tone}>{index > 0 ? " · " : ""}{part.text}</span>
                ))}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

// Inline dropdown so users can jump between groups without going back to the
// index — groups behave like switchable workspaces.
function GroupSwitcher({
  currentId,
  currentName,
  currency,
  memberCount,
}: {
  currentId: number;
  currentName: string;
  currency: string;
  memberCount: number;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { data } = useApiData<{ groups: {
    id: number;
    name: string;
    currency: string;
    memberCount: number;
    myNetCents: number;
    unitNets?: {
      unitId: number;
      name: string;
      reconcile: boolean;
      netCents: number;
      owesCents: number;
      owedCents: number;
    }[];
    unreadMessages?: number;
  }[] }>("/api/groups");
  const groups = data?.groups ?? [];

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    const onClick = () => setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onClick);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || groups.length === 0) return;
    const selected = listRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    (selected ?? listRef.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
  }, [open, groups.length]);

  function moveOptionFocus(event: React.KeyboardEvent<HTMLDivElement>) {
    const options = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    const current = options.indexOf(document.activeElement as HTMLElement);
    let next = current;
    if (event.key === "ArrowDown") next = current < options.length - 1 ? current + 1 : 0;
    else if (event.key === "ArrowUp") next = current > 0 ? current - 1 : options.length - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = options.length - 1;
    else return;
    event.preventDefault();
    options[next]?.focus();
  }

  return (
    <div className="relative">
      <div className="flex min-w-0 items-center gap-2">
      <button
        ref={triggerRef}
        onClick={(e) => { e.stopPropagation(); setOpen((o) => !o); }}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="group-switcher-listbox"
        aria-label={`Switch group (current: ${currentName})`}
        className="flex min-w-0 items-center gap-1.5 rounded-xl text-left text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--group-color)]"
      >
        <span className="min-w-0 max-w-full truncate text-title font-bold tracking-tight">{currentName}</span>
        <ChevronDown className={`h-5 w-5 shrink-0 text-[var(--group-muted)] transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      <span className="min-w-0 truncate text-meta font-medium text-[var(--group-muted)]">{memberCount} {memberCount === 1 ? "member" : "members"} · {currency}</span>
      </div>
      {open && (
        <div
          className="absolute left-0 right-0 top-full z-40 mt-1.5 max-h-[60dvh] overflow-y-auto rounded-xl border border-line bg-card p-1.5 text-ink shadow-pop"
        >
          <div
            ref={listRef}
            id="group-switcher-listbox"
            role="listbox"
            aria-label="Your groups"
            onKeyDown={moveOptionFocus}
          >
            {groups.length === 0 ? (
              <p role="status" className="px-3 py-2.5 text-body text-ink-faint">Loading groups…</p>
            ) : groups.map((g) => (
              <Link
                key={g.id}
                href={`/groups/${g.id}`}
                role="option"
                aria-selected={g.id === currentId}
                tabIndex={g.id === currentId ? 0 : -1}
                onClick={() => setOpen(false)}
                className={`group-hue-${g.id % 6} flex min-h-[var(--row-h)] items-center gap-3 rounded-lg px-2.5 py-1.5 hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none ${g.id === currentId ? "bg-subtle" : ""}`}
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--group-soft)] text-[var(--group-ink)]">
                  <Users className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <RowTitle>{g.name}</RowTitle>
                  <RowMeta>{g.memberCount} {g.memberCount === 1 ? "member" : "members"} · {g.currency}</RowMeta>
                </span>
                <span
                  className={`flex min-w-0 shrink-0 flex-col items-end text-right text-body font-semibold ${g.myNetCents > 0 ? "text-owed" : g.myNetCents < 0 ? "text-owe" : "text-ink-faint"}`}
                  title={g.myNetCents === 0 && g.unitNets?.length ? g.unitNets.map((unit) => unit.name).join(", ") : undefined}
                >
                  <span className="tnum">
                    {g.myNetCents === 0
                      ? g.unitNets && g.unitNets.length > 0
                        ? <span className="whitespace-nowrap font-normal text-ink-faint">Money settled</span>
                        : "settled"
                      : <Money cents={g.myNetCents} currency={g.currency} signed />}
                  </span>
                  {g.unitNets && g.unitNets.length > 0 && (
                    <span className="text-meta font-normal">
                      <UnitDebts units={g.unitNets} />
                    </span>
                  )}
                </span>
                {!!g.unreadMessages && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-label="Unread messages" />}
              </Link>
            ))}
          </div>
          <Link href="/groups" className="mt-1 flex min-h-[var(--control-h)] items-center border-t border-line px-3 text-body font-medium text-accent hover:bg-subtle">
            All groups
          </Link>
        </div>
      )}
    </div>
  );
}
