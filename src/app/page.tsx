"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import {
  ArrowRight, Bell, Check, CheckCircle2, ChevronDown, ChevronRight, CreditCard,
  HandCoins, History, Receipt, Scale, UserRound,
} from "lucide-react";
import { fmtMoney, forgetReads, useApiData, useSync } from "@/lib/client";
import { AppShell, useOffline } from "@/components/shell";
import {
  Avatar, Button, Card, CardHeader, LoadError, Money, RowMeta, RowTitle, Segmented,
} from "@/components/ui";
import { useRemind, type FriendWithBalances } from "@/components/friend-balances";
import type { FriendObligation } from "@/lib/balances";
import { obligationKey } from "@/lib/obligation-key";
import { formatUnitAmount } from "@/lib/units";

const DirectSettleModal = dynamic(() => import("@/components/direct-settle-modal").then((m) => m.DirectSettleModal));

const HOME_MODULE_PRELOADS = [
  () => import("@/components/direct-settle-modal"),
];
const homeModulesPreloaded = new Set<() => Promise<unknown>>();
function preloadHomeModules() {
  for (const load of HOME_MODULE_PRELOADS) {
    if (homeModulesPreloaded.has(load)) continue;
    homeModulesPreloaded.add(load);
    void load().catch(() => { homeModulesPreloaded.delete(load); });
  }
}

interface Friend {
  id: number;
  displayName: string;
  username: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
}

interface BalanceExplanationEntry {
  kind: "expense" | "repayment" | "adjustment" | "simplification" | "carry_forward";
  id: number | null;
  title: string;
  date: string | null;
  signedCents: number;
  detail: string;
  href: string | null;
}

interface SimplificationPath {
  viewerGroupNetCents: number;
  counterpartyGroupNetCents: number;
  directBilateralNetCents: number;
  nettingDeltaCents: number;
  memberNets: { userId: number; displayName: string; netCents: number }[];
  transfers: { fromId: number; fromName: string; toId: number; toName: string; amountCents: number }[];
}

interface BalanceExplanationData {
  scope: "group" | "direct";
  groupId: number | null;
  groupName: string | null;
  currency: string;
  friendId: number;
  friendName: string;
  canonicalSignedCents: number;
  canonicalTransferCents: number;
  direction: "viewer_owes_counterparty" | "counterparty_owes_viewer" | "settled";
  simplified: boolean;
  entries: BalanceExplanationEntry[];
  earlierEntries?: BalanceExplanationEntry[];
  relatedEntries?: BalanceExplanationEntry[];
  simplificationPath?: SimplificationPath;
  disclosures: string[];
}

interface BalanceRowItem {
  key: string;
  friend: Friend;
  obligation: FriendObligation;
}

function currencyTotals(items: BalanceRowItem[]): [string, number][] {
  const byCurrency = new Map<string, number>();
  for (const item of items) {
    const cur = item.obligation.currency;
    byCurrency.set(cur, (byCurrency.get(cur) ?? 0) + Math.abs(item.obligation.netCents));
  }
  return [...byCurrency.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export default function Dashboard() {
  const { data: friendsData, error: friendsError, reload: reloadFriends, reloadFresh: reloadFriendsFresh } =
    useApiData<{ friends: Friend[] }>("/api/friends", 0, { sync: false });
  const { data: groupsData, reloadFresh: reloadGroupsFresh } =
    useApiData<{ groups: { id: number }[] }>("/api/groups", 0, { sync: false });
  const friends = friendsData?.friends ?? null;
  const groups = groupsData?.groups ?? null;
  const offline = useOffline();
  const [settle, setSettle] = useState<{ friend: FriendWithBalances; key: string; sign: -1 | 1 } | null>(null);
  const [selectedTab, setSelectedTab] = useState<"owed" | "owe" | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [explainRevision, setExplainRevision] = useState(0);
  const { remind, sentTo } = useRemind();

  useEffect(() => {
    let idle: number | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if ("requestIdleCallback" in window) idle = window.requestIdleCallback(preloadHomeModules, { timeout: 150 });
    else timer = setTimeout(preloadHomeModules, 120);
    window.addEventListener("pointerdown", preloadHomeModules, { passive: true });
    window.addEventListener("focus", preloadHomeModules);
    return () => {
      if (idle !== null) window.cancelIdleCallback(idle);
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener("pointerdown", preloadHomeModules);
      window.removeEventListener("focus", preloadHomeModules);
    };
  }, []);

  const owedItems: BalanceRowItem[] = [];
  const oweItems: BalanceRowItem[] = [];
  for (const friend of friends ?? []) {
    for (const obligation of friend.obligations) {
      if (obligation.kind === "unit" || obligation.netCents === 0) continue;
      const item: BalanceRowItem = {
        key: `${friend.id}:${obligationKey(obligation)}`,
        friend,
        obligation,
      };
      if (obligation.netCents > 0) owedItems.push(item);
      else oweItems.push(item);
    }
  }
  owedItems.sort((a, b) => b.obligation.netCents - a.obligation.netCents || a.friend.displayName.localeCompare(b.friend.displayName));
  oweItems.sort((a, b) => Math.abs(b.obligation.netCents) - Math.abs(a.obligation.netCents) || a.friend.displayName.localeCompare(b.friend.displayName));

  const owedTotals = currencyTotals(owedItems);
  const oweTotals = currencyTotals(oweItems);
  const activeTab: "owed" | "owe" = selectedTab ?? (owedItems.length > 0 ? "owed" : oweItems.length > 0 ? "owe" : "owed");
  const activeItems = activeTab === "owed" ? owedItems : oweItems;

  const openUnitLines = (friends ?? []).flatMap((f) =>
    f.obligations
      .filter((o) => o.kind === "unit" && o.netCents !== 0)
      .map((o) => {
        const amount = formatUnitAmount(Math.abs(o.netCents), o.unitName ?? "unit");
        return o.netCents < 0
          ? { text: `You owe ${f.displayName} ${amount}`, tone: "owe" as const, amount, friend: f, obligation: o }
          : { text: `${f.displayName} owes you ${amount}`, tone: "owed" as const, amount, friend: f, obligation: o };
      })
  );

  const emptyAccount = friends !== null && groups !== null && friends.length === 0 && groups.length === 0;
  const allSettled = friends !== null && owedItems.length === 0 && oweItems.length === 0 && openUnitLines.length === 0;

  const load = useCallback(() => {
    reloadFriendsFresh();
    reloadGroupsFresh();
    setExplainRevision((r) => r + 1);
  }, [reloadFriendsFresh, reloadGroupsFresh]);

  useSync((c, prev) => {
    if (
      c.activityCursor !== prev.activityCursor ||
      c.nudgeCursor !== prev.nudgeCursor ||
      c.requestCursor !== prev.requestCursor
    ) {
      load();
    }
  });

  useEffect(() => {
    window.addEventListener("splitwisest:expense-saved", load);
    return () => window.removeEventListener("splitwisest:expense-saved", load);
  }, [load]);

  return (
    <AppShell title="Home">
      {friends === null && friendsError ? (
        <Card>
          <LoadError what="balances" message={friendsError} onRetry={reloadFriends} />
        </Card>
      ) : friends === null ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="skeleton h-24 w-full rounded-2xl" />
            <div className="skeleton h-24 w-full rounded-2xl" />
          </div>
          <div className="skeleton h-10 w-60 rounded-full" />
          <Card className="space-y-2 p-3">
            {[...Array(4)].map((_, i) => <div key={i} className="skeleton h-14 w-full" />)}
          </Card>
        </div>
      ) : emptyAccount ? (
        <Card className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
          <p className="text-amount font-semibold tracking-tight text-ink">No balances yet</p>
          <Link prefetch={false} href="/groups"><Button variant="primary">Create a group</Button></Link>
        </Card>
      ) : allSettled ? (
        <Card className="px-4 py-4">
          <p className="flex min-h-11 items-center gap-2.5 text-amount font-semibold tracking-tight text-ink">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-owed-soft text-owed">
              <CheckCircle2 className="h-5 w-5" aria-hidden />
            </span>
            You&rsquo;re all settled up
          </p>
        </Card>
      ) : (
        <div className="space-y-3 pb-6 md:pb-0">
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => { setSelectedTab("owed"); setExpandedKey(null); }}
              className={`flex h-full min-h-24 flex-col justify-between rounded-2xl border bg-card px-4 py-3 text-left shadow-card transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                activeTab === "owed" ? "border-owed/50 ring-1 ring-owed/25" : "border-line hover:border-line-strong"
              }`}
            >
              <span className="text-meta font-semibold text-ink-soft">You are owed</span>
              <div className="mt-1 space-y-0.5">
                {owedTotals.length === 0 ? (
                  <p className="tnum text-amount font-bold tracking-tight text-ink-faint sm:text-amount-lg">$0.00</p>
                ) : (
                  owedTotals.map(([cur, cents]) => (
                    <p key={cur} className="tnum text-amount font-bold tracking-tight text-owed sm:text-amount-lg">
                      {fmtMoney(cents, cur)}
                    </p>
                  ))
                )}
              </div>
            </button>
            <button
              type="button"
              onClick={() => { setSelectedTab("owe"); setExpandedKey(null); }}
              className={`flex h-full min-h-24 flex-col justify-between rounded-2xl border bg-card px-4 py-3 text-left shadow-card transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent ${
                activeTab === "owe" ? "border-owe/50 ring-1 ring-owe/25" : "border-line hover:border-line-strong"
              }`}
            >
              <span className="text-meta font-semibold text-ink-soft">You owe</span>
              <div className="mt-1 space-y-0.5">
                {oweTotals.length === 0 ? (
                  <p className="tnum text-amount font-bold tracking-tight text-ink-faint sm:text-amount-lg">$0.00</p>
                ) : (
                  oweTotals.map(([cur, cents]) => (
                    <p key={cur} className="tnum text-amount font-bold tracking-tight text-owe sm:text-amount-lg">
                      {fmtMoney(cents, cur)}
                    </p>
                  ))
                )}
              </div>
            </button>
          </div>

          <div className="flex min-h-[var(--control-h)] items-center justify-between gap-2">
            <Segmented
              label="Balance direction"
              value={activeTab}
              onChange={(value) => { setSelectedTab(value); setExpandedKey(null); }}
              options={[
                { value: "owed", label: `Owed to you (${owedItems.length})` },
                { value: "owe", label: `You owe (${oweItems.length})` },
              ]}
            />
          </div>

          <Card className="overflow-hidden">
            {activeItems.length === 0 ? (
              <p className="flex items-center gap-2 px-4 py-4 text-body text-ink-faint">
                <Scale className="h-4 w-4 shrink-0" aria-hidden />
                {activeTab === "owed" ? "Nobody owes you right now." : "You don't owe anyone right now."}
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {activeItems.map((item) => {
                  const isOpen = expandedKey === item.key;
                  const creditor = item.obligation.netCents > 0;
                  const amount = fmtMoney(Math.abs(item.obligation.netCents), item.obligation.currency);
                  const scopeLabel = item.obligation.groupName ?? "Direct balance";
                  return (
                    <li key={item.key}>
                      <button
                        type="button"
                        onClick={() => setExpandedKey(isOpen ? null : item.key)}
                        aria-expanded={isOpen}
                        className="flex min-h-[var(--row-h)] w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-subtle/60 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                      >
                        <Avatar name={item.friend.displayName} />
                        <span className="min-w-0 flex-1">
                          <RowTitle className="font-semibold" title={item.friend.displayName}>
                            {item.friend.displayName}
                          </RowTitle>
                          <RowMeta>{scopeLabel}</RowMeta>
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          <span className={`tnum text-row font-bold ${creditor ? "text-owed" : "text-owe"}`}>
                            {amount}
                          </span>
                          <ChevronDown
                            className={`h-4 w-4 text-ink-faint transition-transform ${isOpen ? "rotate-180" : ""}`}
                            aria-hidden
                          />
                        </span>
                      </button>
                      {isOpen && (
                        <PersonBreakdownPanel
                          item={item}
                          revision={explainRevision}
                          offline={offline}
                          reminded={sentTo === item.friend.id}
                          onRemind={() => remind(item.friend)}
                          onSettle={() => setSettle({
                            friend: item.friend,
                            key: obligationKey(item.obligation),
                            sign: creditor ? 1 : -1,
                          })}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Card>

          {openUnitLines.length > 0 && (
            <Card>
              <CardHeader title="Custom units" meta={openUnitLines.length} />
              <ul className="divide-y divide-line">
                {openUnitLines.map((line, index) => (
                  <li key={`${line.text}-${index}`} className="flex min-h-[var(--row-h)] flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                    <p className={`min-w-0 flex-1 text-body font-medium ${line.tone === "owe" ? "text-owe" : "text-owed"}`}>
                      {line.text}
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setSettle({
                        friend: line.friend,
                        key: obligationKey(line.obligation),
                        sign: line.tone === "owe" ? -1 : 1,
                      })}
                      disabled={offline}
                    >
                      <HandCoins className="h-4 w-4" aria-hidden /> Record {line.amount}
                    </Button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}

      {settle && (
        <DirectSettleModal
          friend={settle.friend}
          initialKey={settle.key}
          preferredSign={settle.sign}
          onClose={() => setSettle(null)}
          onSaved={load}
        />
      )}
    </AppShell>
  );
}

function PersonBreakdownPanel({
  item,
  revision,
  offline,
  reminded,
  onRemind,
  onSettle,
}: {
  item: BalanceRowItem;
  revision: number;
  offline: boolean;
  reminded: boolean;
  onRemind: () => void;
  onSettle: () => void;
}) {
  const { friend, obligation } = item;
  const creditor = obligation.netCents > 0;
  const currency = obligation.currency;
  const path = `/api/balances/explain?friendId=${friend.id}${obligation.groupId !== null ? `&groupId=${obligation.groupId}` : ""}&currency=${encodeURIComponent(currency)}`;
  const { data, error, reload, reloadFresh } = useApiData<BalanceExplanationData>(path, 0, { sync: false });
  const [showEarlier, setShowEarlier] = useState(false);

  useEffect(() => {
    if (revision > 0) {
      forgetReads([path]);
      reloadFresh();
    }
  }, [revision, path, reloadFresh]);

  const owesDirection = data?.direction === "viewer_owes_counterparty";

  return (
    <div className="border-t border-line bg-subtle/40 px-4 py-3">
      {!data && error ? (
        <p className="text-body text-ink-soft">
          Could not load breakdown.{" "}
          <button type="button" onClick={reload} className="font-semibold text-accent hover:underline">
            Try again
          </button>
        </p>
      ) : !data ? (
        <div className="space-y-2 py-1" role="status">
          <span className="sr-only">Loading breakdown…</span>
          <div className="skeleton h-12 w-full rounded-xl" />
          <div className="skeleton h-12 w-full rounded-xl" />
        </div>
      ) : (
        <div className="space-y-2.5">
          {data.entries.length === 0 ? (
            <p className="text-body text-ink-faint">No matching records.</p>
          ) : (
            <ul className="space-y-1.5">
              {data.entries.map((entry) => (
                <ExplanationRow
                  key={`${entry.kind}-${entry.id ?? entry.title}`}
                  entry={entry}
                  currency={currency}
                  owesDirection={owesDirection}
                  creditor={creditor}
                />
              ))}
            </ul>
          )}

          {data.simplificationPath && (
            <div className="rounded-xl border border-line bg-card px-3 py-2.5 text-body">
              <p className="text-meta font-semibold uppercase tracking-wide text-ink-faint">
                Simplification path{data.groupName ? ` · ${data.groupName}` : ""}
              </p>
              <div className="mt-1.5 grid grid-cols-1 gap-1 text-meta text-ink-soft sm:grid-cols-2">
                <p>
                  Direct expenses &amp; payments:{" "}
                  <Money cents={data.simplificationPath.directBilateralNetCents} currency={currency} signed className="font-semibold" />
                </p>
                <p>
                  Your group net:{" "}
                  <Money cents={data.simplificationPath.viewerGroupNetCents} currency={currency} signed className="font-semibold" />
                </p>
              </div>
              {data.simplificationPath.memberNets.length > 0 && (
                <div className="mt-2 border-t border-line pt-2">
                  <p className="text-meta font-medium text-ink-faint">Group net balances</p>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {data.simplificationPath.memberNets.map((m) => (
                      <span
                        key={m.userId}
                        className="inline-flex items-center gap-1 rounded-full border border-line bg-subtle/60 px-2.5 py-0.5 text-meta"
                      >
                        <span className="font-medium text-ink">{m.displayName}</span>
                        <Money cents={m.netCents} currency={currency} signed className="font-semibold" />
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {data.simplificationPath.transfers.length > 0 && (
                <div className="mt-2 border-t border-line pt-2">
                  <p className="text-meta font-medium text-ink-faint">Simplified transfers</p>
                  <ul className="mt-1 space-y-1">
                    {data.simplificationPath.transfers.map((t, idx) => {
                      const isThisPair =
                        (t.fromId === friend.id && t.toName === "You") ||
                        (t.toId === friend.id && t.fromName === "You");
                      return (
                        <li
                          key={`${t.fromId}-${t.toId}-${idx}`}
                          className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-meta ${
                            isThisPair ? "bg-accent-soft/70 font-semibold text-ink" : "text-ink-soft"
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            <span className="truncate">{t.fromName}</span>
                            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-ink-faint" aria-hidden />
                            <span className="truncate">{t.toName}</span>
                          </span>
                          <span className="tnum shrink-0 font-semibold">{fmtMoney(t.amountCents, currency)}</span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}

          {data.relatedEntries && data.relatedEntries.length > 0 && (
            <div className="space-y-1.5 pt-1">
              <p className="text-meta font-semibold text-ink-faint">
                Recent {data.groupName ?? "group"} activity included in your net
              </p>
              <ul className="space-y-1.5">
                {data.relatedEntries.map((entry) => (
                  <ExplanationRow
                    key={`related-${entry.kind}-${entry.id ?? entry.title}`}
                    entry={entry}
                    currency={currency}
                    owesDirection={owesDirection}
                    creditor={creditor}
                    supporting
                  />
                ))}
              </ul>
            </div>
          )}

          <div className={`flex min-h-[var(--control-h-sm)] items-center justify-between gap-2 rounded-xl border px-3 py-2 ${
            creditor ? "border-owed/25 bg-owed-soft/60" : "border-owe/25 bg-owe-soft/60"
          }`}>
            <span className="text-body font-semibold text-ink">
              {creditor ? `Total ${friend.displayName} owes you` : `Total you owe ${friend.displayName}`}
            </span>
            <span className={`tnum text-body font-bold ${creditor ? "text-owed" : "text-owe"}`}>
              {fmtMoney(data.canonicalTransferCents, currency)}
            </span>
          </div>

          {data.earlierEntries && data.earlierEntries.length > 0 && (
            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => setShowEarlier((open) => !open)}
                aria-expanded={showEarlier}
                className="inline-flex min-h-[var(--control-h-sm)] items-center gap-1.5 rounded-lg px-1.5 text-meta font-medium text-ink-faint transition-colors hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showEarlier ? "rotate-180" : ""}`} aria-hidden />
                {showEarlier
                  ? "Hide earlier settled history"
                  : `Show earlier settled history (${data.earlierEntries.length})`}
              </button>
              {showEarlier && (
                <ul className="mt-1.5 space-y-1.5 opacity-80">
                  {data.earlierEntries.map((entry) => (
                    <ExplanationRow
                      key={`earlier-${entry.kind}-${entry.id ?? entry.title}`}
                      entry={entry}
                      currency={currency}
                      owesDirection={owesDirection}
                      creditor={creditor}
                    />
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={onSettle}
              disabled={offline}
            >
              <HandCoins className="h-4 w-4" aria-hidden />
              {creditor ? "Record payment received" : "Record payment"}
            </Button>
            {creditor && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={onRemind}
                disabled={offline}
              >
                {reminded ? <><Check className="h-4 w-4 text-owed" aria-hidden /> Reminded</> : <><Bell className="h-4 w-4" aria-hidden /> Remind</>}
              </Button>
            )}
            <Link prefetch={false} href={`/people/${friend.id}`}>
              <Button type="button" size="sm" variant="secondary">
                <UserRound className="h-4 w-4" aria-hidden /> Profile
              </Button>
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

function ExplanationRow({
  entry,
  currency,
  owesDirection,
  creditor = false,
  supporting = false,
}: {
  entry: BalanceExplanationEntry;
  currency: string;
  owesDirection: boolean;
  creditor?: boolean;
  supporting?: boolean;
}) {
  const Icon = entry.kind === "expense"
    ? Receipt
    : entry.kind === "repayment"
      ? CreditCard
      : entry.kind === "carry_forward"
        ? History
        : Scale;
  const contribution = creditor || !owesDirection ? entry.signedCents : -entry.signedCents;
  const tone = contribution === 0
    ? "text-ink-faint"
    : creditor
      ? contribution > 0 ? "text-owed" : "text-owe"
      : contribution > 0 ? "text-owe" : "text-owed";
  const supportingLabel = entry.signedCents === 0
    ? fmtMoney(0, currency)
    : entry.kind === "repayment"
      ? `${entry.signedCents > 0 ? "paid" : "received"} ${fmtMoney(Math.abs(entry.signedCents), currency)}`
      : `${entry.signedCents > 0 ? "owed you" : "your share"} ${fmtMoney(Math.abs(entry.signedCents), currency)}`;

  const content = (
    <>
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle text-ink-soft">
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium text-ink">{entry.title}</span>
        <span className="block truncate text-meta text-ink-faint">
          {entry.date ? `${entry.date} · ` : ""}{entry.detail}
        </span>
      </span>
      {supporting ? (
        <span className="tnum shrink-0 whitespace-nowrap text-meta font-medium text-ink-soft">{supportingLabel}</span>
      ) : (
        <span className={`tnum shrink-0 text-body font-semibold ${tone}`}>
          {contribution > 0 ? "+" : contribution < 0 ? "−" : ""}{fmtMoney(Math.abs(contribution), currency)}
        </span>
      )}
      {entry.href && <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />}
    </>
  );

  const className = "flex min-h-[var(--row-h)] w-full items-center gap-2.5 rounded-xl border border-line bg-card px-3 py-2 text-left transition-colors hover:bg-subtle";
  const href = entry.href
    ? entry.href.startsWith("/groups/")
      ? `${entry.href}${entry.href.includes("?") ? "&" : "?"}from=home`
      : entry.href
    : null;

  return (
    <li>
      {href ? (
        <Link prefetch={false} href={href} className={className}>
          {content}
        </Link>
      ) : (
        <div className={className}>{content}</div>
      )}
    </li>
  );
}
