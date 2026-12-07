"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { Users, ScrollText, Scale, ArrowRight, CheckCircle2, ChevronRight, Receipt, Sparkles, HandCoins, CreditCard } from "lucide-react";
import { fmtMoney, fmtTime, forgetReads, useApiData, useMe, useSync } from "@/lib/client";
import { ActivitySummary } from "@/components/activity-summary";
import { AppShell, useOffline } from "@/components/shell";
import { Button, Card, CardHeader, Money, EmptyState, Avatar, HeaderLink, LoadError, RowMeta, RowTitle } from "@/components/ui";
import { FriendBalanceRow, sortByUrgency, useRemind, type FriendWithBalances } from "@/components/friend-balances";
import { GroupNet, UnitDebts } from "@/components/group-net";
import type { FriendObligation } from "@/lib/balances";
import { obligationKey } from "@/lib/obligation-key";
import { formatUnitAmount } from "@/lib/units";

const DirectSettleModal = dynamic(() => import("@/components/direct-settle-modal").then((m) => m.DirectSettleModal));

interface Group {
  id: number;
  name: string;
  currency: string;
  memberCount: number;
  expenseCount: number;
  myNetCents: number;
  unitNets: { unitId: number; name: string; reconcile: boolean; netCents: number; owesCents: number; owedCents: number }[];
}

interface Friend {
  id: number;
  displayName: string;
  username: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
}

interface Activity {
  id: number;
  groupId: number | null;
  groupName: string | null;
  actorId: number;
  actorName: string;
  actionText: string;
  type: string;
  summary: string;
  createdAt: string;
}

const SETTLE_PREVIEW = 6;

export default function Dashboard() {
  const me = useMe();
  const { data: groupsData, error: groupsError, reload: reloadGroups, reloadFresh: reloadGroupsFresh } = useApiData<{ groups: Group[] }>("/api/groups", 0, { sync: false });
  const { data: friendsData, error: friendsError, reload: reloadFriends, reloadFresh: reloadFriendsFresh } = useApiData<{ friends: Friend[] }>("/api/friends", 0, { sync: false });
  const { data: activityData, error: activityError, reload: reloadActivity, reloadFresh: reloadActivityFresh } = useApiData<{ activity: Activity[] }>("/api/activity", 0, { sync: false });
  const groups = groupsData?.groups ?? null;
  const friends = friendsData?.friends ?? null;
  const activity = activityData?.activity ?? null;
  const offline = useOffline();
  const [settle, setSettle] = useState<{ friend: FriendWithBalances; key: string; sign: -1 | 1 } | null>(null);
  const { remind, sentTo } = useRemind();

  // Net position per currency. Currencies never sum together.
  const netByCur: Record<string, number> = {};
  let owedTotal = 0;
  let oweTotal = 0;
  const obligationCurrencies = new Set<string>();
  for (const f of friends ?? []) {
    for (const [cur, amt] of Object.entries(f.netByCurrency)) {
      netByCur[cur] = (netByCur[cur] ?? 0) + amt;
    }
    for (const obligation of f.obligations) {
      if (obligation.kind === "unit") continue;
      obligationCurrencies.add(obligation.currency);
      if (obligation.netCents > 0) owedTotal += obligation.netCents;
      else oweTotal -= obligation.netCents;
    }
  }
  const currencies = Object.entries(netByCur).filter(([, v]) => v !== 0);
  const singleCur = obligationCurrencies.size === 1 ? [...obligationCurrencies][0] : null;
  const withBalances = sortByUrgency((friends ?? []).filter((f) => f.obligations.some((o) => o.netCents !== 0)));
  const hasDirectBalances = (friends ?? []).some((f) => f.obligations.some((o) => o.groupId === null && o.netCents !== 0));
  const directNetByCurrency: Record<string, number> = {};
  for (const f of friends ?? []) {
    for (const obligation of f.obligations) {
      if (obligation.groupId !== null || obligation.kind === "unit") continue;
      directNetByCurrency[obligation.currency] = (directNetByCurrency[obligation.currency] ?? 0) + obligation.netCents;
    }
  }
  const directNets = Object.entries(directNetByCurrency).filter(([, value]) => value !== 0);
  const emptyAccount = friends !== null && groups !== null && friends.length === 0 && groups.length === 0;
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
  const activityPeek = (activity ?? []).filter((a) => !/joined the group|are now friends|created the group|joined Split(?:sies|[Ww]isest)/i.test(a.summary));
  const topOwe = findTopOwe(withBalances);
  const topOwed = topOwe ? null : findTopOwed(withBalances);
  const heroDebt = topOwe ?? topOwed;
  const hasHeroDebt = Boolean(heroDebt);
  const explanationPath = heroDebt
    ? `/api/balances/explain?friendId=${heroDebt.friend.id}${heroDebt.obligation.groupId !== null ? `&groupId=${heroDebt.obligation.groupId}` : ""}&currency=${encodeURIComponent(heroDebt.obligation.currency)}`
    : "/api/balances/explain";
  const explanationRead = useApiData<BalanceExplanationData>(
    explanationPath,
    0,
    { sync: false, enabled: hasHeroDebt },
  );
  const reloadExplanationFresh = explanationRead.reloadFresh;
  const load = useCallback(() => {
    reloadGroupsFresh();
    reloadFriendsFresh();
    reloadActivityFresh();
    if (hasHeroDebt) {
      forgetReads([explanationPath]);
      reloadExplanationFresh();
    }
  }, [reloadGroupsFresh, reloadFriendsFresh, reloadActivityFresh, reloadExplanationFresh, explanationPath, hasHeroDebt]);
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
  const explanationMatches = Boolean(
    heroDebt && explanationRead.data &&
    explanationRead.data.friendId === heroDebt.friend.id &&
    explanationRead.data.groupId === heroDebt.obligation.groupId &&
    explanationRead.data.currency === heroDebt.obligation.currency &&
    explanationRead.data.canonicalSignedCents === heroDebt.obligation.netCents
  );
  const explanation: ExplanationState = !heroDebt
    ? { state: "none" }
    : explanationMatches && explanationRead.data
      ? { state: "ready", explanation: explanationRead.data }
      : explanationRead.error && !explanationRead.data
        ? { state: "error", retry: explanationRead.reload }
        : { state: "loading" };
  const topFriendId = heroDebt?.friend.id ?? null;
  const topGroupId = heroDebt?.obligation.groupId ?? null;
  const topCurrency = heroDebt?.obligation.currency ?? null;
  const topNetCents = heroDebt?.obligation.netCents ?? null;
  useEffect(() => {
    if (topFriendId === null || topNetCents === null || !explanationRead.data) return;
    if (
      explanationRead.data.friendId === topFriendId &&
      explanationRead.data.groupId === topGroupId &&
      explanationRead.data.currency === topCurrency &&
      explanationRead.data.canonicalSignedCents === topNetCents
    ) return;
    explanationRead.reloadFresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topFriendId, topGroupId, topCurrency, topNetCents]);
  const otherOpen = topOwe
    ? topOwe.friend.obligations.filter((o) => o.netCents !== 0 && obligationKey(o) !== obligationKey(topOwe.obligation))
    : [];
  const hasOtherOpenBalances = heroDebt
    ? (friends ?? []).some((friend) =>
        friend.obligations.some((obligation) =>
          obligation.netCents !== 0 && obligation !== heroDebt.obligation
        )
      )
    : false;
  const unitSettleButton = (line: (typeof openUnitLines)[number]) => (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      onClick={() => setSettle({ friend: line.friend, key: obligationKey(line.obligation), sign: line.tone === "owe" ? -1 : 1 })}
      disabled={offline}
      title={offline ? "You're offline. Reconnect to record a payment." : undefined}
      aria-label={`Record ${line.amount} ${line.tone === "owe" ? "to" : "from"} ${line.friend.displayName}`}
    >
      <HandCoins className="h-4 w-4" aria-hidden /> Record {line.amount}
    </Button>
  );

  return (
    <AppShell title="Home">
      {/* Hero: the answer to "where do I stand?" in one number per currency. */}
      {topOwe ? (
        <Card className="mb-2.5 px-4 pb-4 pt-2 md:mb-3 md:shrink-0 md:px-5 md:pb-5 md:pt-3">
          <SettleHero
            meName={me?.displayName ?? "You"}
            friendName={topOwe.friend.displayName}
            obligation={topOwe.obligation}
            explanation={explanation}
            otherOpen={otherOpen}
            hasOtherOpenBalances={hasOtherOpenBalances}
            offline={offline}
            onSettle={() => setSettle({ friend: topOwe.friend, key: obligationKey(topOwe.obligation), sign: -1 })}
          />
        </Card>
      ) : topOwed ? (
        <Card className="mb-2.5 px-4 pb-4 pt-2 md:mb-3 md:shrink-0 md:px-5 md:pb-5 md:pt-3">
          <OwedHero
            meName={me?.displayName ?? "You"}
            friendName={topOwed.friend.displayName}
            obligation={topOwed.obligation}
            explanation={explanation}
            hasOtherOpenBalances={hasOtherOpenBalances}
            offline={offline}
            onSettle={() => setSettle({ friend: topOwed.friend, key: obligationKey(topOwed.obligation), sign: 1 })}
          />
        </Card>
      ) : (
      <Card className="mb-2.5 px-4 py-2 md:mb-3 md:shrink-0 md:pb-4 md:pt-3">
        <h1 className="flex min-h-11 items-center text-body font-medium text-ink-soft">{currencies.length > 1 ? "Your balances" : "Your balance"}</h1>
        {friends === null && friendsError ? (
          <p role="alert" className="min-h-11 py-2.5 text-body text-ink-soft">Your balance could not load. <button type="button" onClick={reloadFriends} className="inline-flex min-h-[var(--control-h-sm)] items-center font-semibold text-accent">Try again</button></p>
        ) : friends === null ? (
          <div className="space-y-2 py-0.5">
            <div className="skeleton h-8 w-40 md:h-10 md:w-44" />
            <div className="skeleton h-3 w-28 md:h-4 md:w-56" />
          </div>
        ) : currencies.length === 0 && withBalances.length === 0 ? (
          emptyAccount ? (
            <div className="flex min-h-11 flex-wrap items-center gap-3 py-1">
              <p className="text-amount font-semibold tracking-tight text-ink">No balances yet</p>
              <Link prefetch={false} href="/groups"><Button variant="primary">Create a group</Button></Link>
            </div>
          ) : (
            <p className="flex min-h-11 items-center gap-2.5 text-amount font-semibold tracking-tight text-ink">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-owed-soft text-owed">
                <CheckCircle2 className="h-5 w-5" aria-hidden />
              </span>
              You&rsquo;re all settled up
            </p>
          )
        ) : (
          <>
            {currencies.length === 0 && (
              openUnitLines.length > 0 ? (
                <div className="flex min-h-11 flex-col justify-center">
                  <p className="text-amount font-semibold tracking-tight text-ink">Money settled</p>
                  {openUnitLines.map((line, index) => (
                    <div key={`${line.text}-${index}`} className="flex min-h-[var(--control-h-sm)] items-center justify-between gap-2 py-0.5">
                      <p className={`min-w-0 text-body font-medium ${line.tone === "owe" ? "text-owe" : "text-owed"}`}>
                        {line.text}
                      </p>
                      {unitSettleButton(line)}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="flex min-h-11 items-center text-amount font-semibold tracking-tight text-ink">Your balances offset overall</p>
              )
            )}
            {currencies.map(([cur, amt]) => (
              <div key={cur} className="mr-5 inline-block max-w-full align-top sm:mr-8">
                <p className={`${currencies.length > 1 ? "text-amount sm:text-amount-lg" : "text-amount-lg md:text-hero"} font-semibold tracking-tight tnum ${amt > 0 ? "text-owed" : "text-owe"}`}>
                  <Money cents={amt} currency={cur} signed />
                </p>
                <p className={`text-body font-medium ${amt > 0 ? "text-owed" : "text-owe"}`}>
                  {amt > 0 ? "owed to you" : "you owe"}{currencies.length > 1 ? ` · ${cur}` : ""}
                </p>
              </div>
            ))}
            {currencies.length > 0 && openUnitLines.length > 0 && (
              <div className="clear-both mt-1 space-y-0.5">
                {openUnitLines.map((line, index) => (
                  <div key={`${line.text}-${index}`} className="flex min-h-[var(--control-h-sm)] items-center justify-between gap-2 py-0.5">
                    <p className={`min-w-0 text-body font-medium ${line.tone === "owe" ? "text-owe" : "text-owed"}`}>
                      {line.text}
                    </p>
                    {unitSettleButton(line)}
                  </div>
                ))}
              </div>
            )}
            {singleCur && owedTotal > 0 && oweTotal > 0 && (
              <p className="clear-both mt-1 text-body text-ink-faint">
                <span className="text-owed">{fmtMoney(owedTotal, singleCur)} owed to you</span>
                {" · "}
                <span className="text-owe">{fmtMoney(oweTotal, singleCur)} you owe</span>
              </p>
            )}
          </>
        )}
        <div className="clear-both" />
      </Card>
      )}

      {topOwed && openUnitLines.length > 0 && (
        <Card className="mb-2.5 md:mb-3">
          <CardHeader title="Drinks & custom units" meta={openUnitLines.length} />
          <ul className="divide-y divide-line">
            {openUnitLines.map((line, index) => (
              <li key={`${line.text}-${index}`} className="flex flex-col items-start gap-2 px-4 py-2 sm:flex-row sm:items-center sm:justify-between">
                <p className={`min-w-0 text-body font-medium ${line.tone === "owe" ? "text-owe" : "text-owed"}`}>
                  {line.text}
                </p>
                {unitSettleButton(line)}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {topOwe && !(currencies.length === 1 && owedTotal === 0 && oweTotal === Math.abs(topOwe.obligation.netCents) && !hasDirectBalances) && (
        <div className="mb-2.5 rounded-xl border border-line bg-subtle/60 px-3.5 py-2 md:mb-3">
          <p className="text-meta font-medium text-ink-faint">{hasDirectBalances ? "Overall (groups & direct)" : "Overall"}</p>
          <NetLine currencies={currencies} singleCur={singleCur} owedTotal={owedTotal} oweTotal={oweTotal} compact />
        </div>
      )}

      <GroupChips groups={groups} error={groupsError} onRetry={reloadGroups} hasDirectBalances={hasDirectBalances} directNets={directNets} emptyAccount={emptyAccount} loading={friends === null && !friendsError} />

      <div className="grid grid-cols-1 items-start gap-3 pb-24 md:pb-0 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        {/* What to do next: every open balance, with its action right on the row. */}
        <Card>
          <CardHeader
            title="Who owes whom"
            meta={withBalances.length > 0 ? `${withBalances.length} ${withBalances.length === 1 ? "friend" : "friends"}` : undefined}
            action={<HeaderLink href="/balances">All friends</HeaderLink>}
          />
          {friends === null && friendsError ? (
            <LoadError what="balances" message={friendsError} onRetry={reloadFriends} />
          ) : friends === null ? (
            <SkeletonRows n={3} />
          ) : friends.length === 0 ? (
            <EmptyState
              icon={<Users className="h-6 w-6" />}
              title="No friends yet"
              hint="Invite friends from Friends, or join a group to start splitting."
            />
          ) : withBalances.length === 0 ? (
            <p className="flex items-center gap-2 px-4 py-3 text-body text-ink-faint"><Scale className="h-4 w-4" /> Nobody owes anything right now.</p>
          ) : (
            <>
              <ul className="divide-y divide-line">
                {withBalances.slice(0, SETTLE_PREVIEW).map((f) => (
                  <FriendBalanceRow
                    key={f.id}
                    friend={f}
                    onSettle={(friend, key) => setSettle({ friend, key, sign: -1 })}
                    onRemind={remind}
                    reminded={sentTo === f.id}
                    heroOweKey={topOwe ? `${topOwe.friend.id}:${obligationKey(topOwe.obligation)}` : undefined}
                    offline={offline}
                  />
                ))}
              </ul>
              {withBalances.length > SETTLE_PREVIEW && (
                <Link prefetch={false} href="/balances" className="flex min-h-[var(--control-h)] items-center justify-center border-t border-line text-body font-medium text-accent hover:bg-subtle">
                  {withBalances.length - SETTLE_PREVIEW} more on Friends
                </Link>
              )}
            </>
          )}
        </Card>

        <div className="grid grid-cols-1 gap-3">
          <Card className="hidden md:block">
            <CardHeader title="Your groups" action={<HeaderLink href="/groups">All groups</HeaderLink>} />
            {friends === null && !friendsError ? (
              <SkeletonRows n={3} />
            ) : groups === null && groupsError ? (
              <LoadError what="your groups" message={groupsError} onRetry={reloadGroups} />
            ) : groups === null ? (
              <SkeletonRows n={3} />
            ) : groups.length === 0 ? (
              <EmptyState
                icon={<Users className="h-6 w-6" />}
                title="No groups yet"
                hint="Create a group for a trip, an apartment, or a dinner crew."
                action={emptyAccount ? undefined : <Link prefetch={false} href="/groups"><Button>Create a group</Button></Link>}
              />
            ) : (
              <ul className="divide-y divide-line">
                {groups.map((g) => (
                  <li key={g.id}>
                    <Link href={`/groups/${g.id}`} className={`group-hue-${g.id % 6} flex min-h-[var(--row-h)] items-center gap-3 px-4 py-2 hover:bg-subtle`}>
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--group-soft)] text-[var(--group-ink)]">
                        <Users className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <RowTitle title={g.name}>{g.name}</RowTitle>
                        <RowMeta>
                          {g.memberCount} {g.memberCount === 1 ? "member" : "members"} · {g.expenseCount} {g.expenseCount === 1 ? "expense" : "expenses"}
                        </RowMeta>
                        {g.myNetCents !== 0 && g.unitNets && g.unitNets.length > 0 && (
                          <RowMeta className="tnum">
                            <UnitDebts units={g.unitNets} />
                          </RowMeta>
                        )}
                      </span>
                      <GroupNet cents={g.myNetCents} currency={g.currency} unitNets={g.unitNets} />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <CardHeader title="Recent activity" action={<HeaderLink href="/activity">View all</HeaderLink>} />
            {activity === null && activityError ? (
              <LoadError what="recent activity" message={activityError} onRetry={reloadActivity} />
            ) : activity === null ? (
              <SkeletonRows n={4} />
            ) : activityPeek.length === 0 ? (
              <EmptyState
                icon={<ScrollText className="h-6 w-6" />}
                title="Nothing yet"
                hint="Expenses and payments will show up here."
              />
            ) : (
              <ul className="divide-y divide-line">
                {activityPeek.slice(0, 5).map((a) => (
                  <li key={a.id} className="px-4 py-2">
                    <ActivitySummary activity={a} />
                    <RowMeta>
                      {a.groupName ? `${a.groupName} · ` : ""}
                      {fmtTime(a.createdAt)}
                    </RowMeta>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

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

interface BalanceExplanationEntry {
  kind: "expense" | "repayment" | "adjustment" | "simplification";
  id: number | null;
  title: string;
  date: string | null;
  signedCents: number;
  detail: string;
  href: string | null;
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
  relatedEntries?: BalanceExplanationEntry[];
  disclosures: string[];
}

type ExplanationState =
  | { state: "none" }
  | { state: "loading" }
  | { state: "error"; retry: () => void }
  | { state: "ready"; explanation: BalanceExplanationData };

function findTopOwe<T extends Friend>(friends: T[]): { friend: T; obligation: FriendObligation } | null {
  for (const friend of friends) {
    const obligation = friend.obligations.find((o) => o.kind !== "unit" && o.netCents < 0);
    if (obligation) return { friend, obligation };
  }
  return null;
}

function findTopOwed<T extends Friend>(friends: T[]): { friend: T; obligation: FriendObligation } | null {
  let best: { friend: T; obligation: FriendObligation } | null = null;
  for (const friend of friends) {
    for (const obligation of friend.obligations) {
      if (obligation.kind === "unit" || obligation.netCents <= 0) continue;
      if (!best || obligation.netCents > best.obligation.netCents) best = { friend, obligation };
    }
  }
  return best;
}

function NetLine({ currencies, singleCur, owedTotal, oweTotal, compact = false }: {
  currencies: [string, number][];
  singleCur: string | null;
  owedTotal: number;
  oweTotal: number;
  compact?: boolean;
}) {
  const grossSplit = Boolean(singleCur && owedTotal > 0 && oweTotal > 0);
  if (currencies.length === 1 && !grossSplit) {
    const [cur, amt] = currencies[0];
    return (
      <p className={`${compact ? "text-body" : "mt-0.5 text-body"} font-medium ${amt > 0 ? "text-owed" : amt < 0 ? "text-owe" : "text-ink"}`}>
        {amt > 0 ? `You're owed ${fmtMoney(amt, cur)}` : amt < 0 ? `You owe ${fmtMoney(-amt, cur)}` : "You're settled up"}
      </p>
    );
  }
  return (
    <p className={`flex flex-wrap items-baseline gap-x-3 gap-y-0.5 ${compact ? "text-body" : "mt-0.5 text-body"}`}>
      {currencies.length === 0 && <span className="font-medium text-ink">Your balances offset</span>}
      {currencies.map(([cur, amt], index) => (
        <span key={cur} className={`whitespace-nowrap ${compact ? "font-medium" : "font-semibold"} ${amt > 0 ? "text-owed" : "text-owe"}`}>
          {index === 0 ? "Net " : ""}
          <Money cents={amt} currency={cur} signed />{!grossSplit && ` ${amt > 0 ? "owed to you" : "you owe"}`}{currencies.length > 1 ? ` · ${cur}` : ""}
        </span>
      ))}
      {grossSplit && singleCur && (
        <span className="whitespace-nowrap text-ink-faint">
          <span className="text-owed">{fmtMoney(owedTotal, singleCur)} owed to you</span>
          {" · "}
          <span className="text-owe">{fmtMoney(oweTotal, singleCur)} you owe</span>
        </span>
      )}
    </p>
  );
}

function SettleHero({ meName, friendName, obligation, explanation, otherOpen, hasOtherOpenBalances, offline, onSettle }: {
  meName: string;
  friendName: string;
  obligation: FriendObligation;
  explanation: ExplanationState;
  otherOpen: FriendObligation[];
  hasOtherOpenBalances: boolean;
  offline: boolean;
  onSettle: () => void;
}) {
  const amount = fmtMoney(Math.abs(obligation.netCents), obligation.currency);
  const scopeLabel = obligation.groupName
    ? `In ${obligation.groupName} · ${obligation.currency}`
    : `Direct balance · ${obligation.currency}`;
  const openSentence = (item: FriendObligation) => {
    const where = item.groupName ? ` in ${item.groupName}` : " on your direct balance";
    const openAmount = item.kind === "unit" && item.unitName
      ? `${formatUnitAmount(Math.abs(item.netCents), item.unitName)}${where}`
      : `${fmtMoney(Math.abs(item.netCents), item.currency)}${where}`;
    return item.netCents < 0
      ? `You'll still owe ${friendName} ${openAmount}.`
      : `${friendName} still owes you ${openAmount}.`;
  };
  const settleScope = obligation.groupName ? ` in ${obligation.groupName}` : "";
  const settleCopy = otherOpen.length > 0
    ? `Record ${amount} paid to ${friendName} to clear your ${obligation.currency} balance${settleScope}. ${otherOpen.map(openSentence).join(" ")}`
    : hasOtherOpenBalances
      ? `Record ${amount} paid to ${friendName} to settle up with ${friendName}${settleScope}.`
      : `Record ${amount} paid to ${friendName} to clear your ${obligation.currency} balance${settleScope} and you'll be even.`;
  return (
    <div className="mt-1 flex flex-col items-center text-center">
      <div className="flex items-center gap-2" aria-hidden>
        <Avatar name={meName} size="lg" />
        <ArrowRight className="h-4 w-4 text-ink-faint" />
        <Avatar name={friendName} size="lg" />
      </div>
      <h2 className="mt-3 max-w-full truncate text-title font-semibold tracking-tight text-ink">You owe {friendName}</h2>
      <p className="text-amount-lg font-bold tracking-tight text-owe tnum md:text-hero">{amount}</p>
      <p className="mt-0.5 text-meta text-ink-faint">{scopeLabel}</p>
      {explanation.state === "ready" && explanation.explanation.simplified && obligation.groupName && (
        <p className="mt-1 inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 text-meta font-semibold text-accent-dark">
          <Scale className="h-4 w-4" aria-hidden />
          Simplified across {obligation.groupName} members
        </p>
      )}
      <div className="mt-4 flex w-full items-start gap-3 rounded-xl bg-accent-soft/60 px-3.5 py-2.5 text-left">
        <Sparkles className="mt-0.5 h-5 w-5 shrink-0 text-accent" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold text-ink">Settle up in one step</span>
          <span className="block text-body text-ink-soft">{settleCopy}</span>
        </span>
      </div>
      <Button type="button" onClick={onSettle} disabled={offline} title={offline ? "You're offline. Reconnect to record a payment." : undefined} className="mt-3 w-full">
        <HandCoins className="h-5 w-5" aria-hidden /> Record payment
      </Button>
      {offline && <p className="mt-1 text-meta font-medium text-ink-faint">Needs a connection</p>}
      <ExplanationBreakdown
        state={explanation}
        amount={amount}
        friendName={friendName}
        currency={obligation.currency}
        onSettle={onSettle}
        offline={offline}
        groupHref={obligation.groupId !== null ? `/groups/${obligation.groupId}?tab=balances` : "/balances"}
      />
    </div>
  );
}

function OwedHero({ meName, friendName, obligation, explanation, hasOtherOpenBalances, offline, onSettle }: {
  meName: string;
  friendName: string;
  obligation: FriendObligation;
  explanation: ExplanationState;
  hasOtherOpenBalances: boolean;
  offline: boolean;
  onSettle: () => void;
}) {
  const amount = fmtMoney(obligation.netCents, obligation.currency);
  const scopeLabel = obligation.groupName
    ? `In ${obligation.groupName} · ${obligation.currency}`
    : `Direct balance · ${obligation.currency}`;
  const settleScope = obligation.groupName ? ` in ${obligation.groupName}` : "";
  const owedCopy = hasOtherOpenBalances
    ? `Record ${amount} that ${friendName} paid you to settle up with ${friendName}${settleScope}.`
    : `Record ${amount} that ${friendName} paid you to clear your ${obligation.currency} balance${settleScope} and you'll be even.`;
  return (
    <div className="mt-1 flex flex-col items-center text-center">
      <div className="flex items-center gap-2" aria-hidden>
        <Avatar name={friendName} size="lg" />
        <ArrowRight className="h-4 w-4 text-ink-faint" />
        <Avatar name={meName} size="lg" />
      </div>
      <h2 className="mt-3 max-w-full truncate text-title font-semibold tracking-tight text-ink">{friendName} owes you</h2>
      <p className="text-amount-lg font-bold tracking-tight text-owed tnum md:text-hero">{amount}</p>
      <p className="mt-0.5 text-meta text-ink-faint">{scopeLabel}</p>
      {explanation.state === "ready" && explanation.explanation.simplified && obligation.groupName && (
        <p className="mt-1 inline-flex items-center gap-1 rounded-full bg-accent-soft px-2.5 py-0.5 text-meta font-semibold text-accent-dark">
          <Scale className="h-4 w-4" aria-hidden />
          Simplified across {obligation.groupName} members
        </p>
      )}
      <div className="mt-4 flex w-full items-start gap-3 rounded-xl bg-owed-soft/60 px-3.5 py-2.5 text-left">
        <Sparkles className="mt-0.5 h-5 w-5 shrink-0 text-owed" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold text-ink">Already paid outside Splitsies?</span>
          <span className="block text-body text-ink-soft">{owedCopy}</span>
        </span>
      </div>
      <Button type="button" onClick={onSettle} disabled={offline} title={offline ? "You're offline. Reconnect to record a payment." : undefined} className="mt-3 w-full">
        <HandCoins className="h-5 w-5" aria-hidden /> Record payment received
      </Button>
      {offline && <p className="mt-1 text-meta font-medium text-ink-faint">Needs a connection</p>}
      <ExplanationBreakdown
        state={explanation}
        amount={amount}
        friendName={friendName}
        currency={obligation.currency}
        onSettle={onSettle}
        offline={offline}
        groupHref={obligation.groupId !== null ? `/groups/${obligation.groupId}?tab=balances` : "/balances"}
        creditor
      />
    </div>
  );
}

function ExplanationBreakdown({ state, amount, friendName, currency, onSettle, offline, groupHref, creditor = false }: {
  state: ExplanationState;
  amount: string;
  friendName: string;
  currency: string;
  onSettle: () => void;
  offline: boolean;
  groupHref: string;
  creditor?: boolean;
}) {
  if (state.state === "none") return null;
  const owesDirection = state.state === "ready" && state.explanation.direction === "viewer_owes_counterparty";
  const summaryClass = `mt-2 flex min-h-[var(--control-h-sm)] w-full items-center justify-between gap-2 px-3 py-2.5 ${
    creditor
      ? "rounded-xl border border-owed/20 bg-owed-soft/70"
      : owesDirection
        ? "rounded-xl border border-owe/20 bg-owe-soft/70"
        : "rounded-xl border border-line bg-card"
  }`;
  const summary = state.state === "ready" ? (
    creditor ? (
      <>
        <span className="text-body font-semibold text-ink">Still owed</span>
        <span className="flex items-center gap-1 text-body font-bold tnum text-owed">
          {fmtMoney(state.explanation.canonicalTransferCents, currency)}
          <ChevronRight className="h-4 w-4" aria-hidden />
        </span>
      </>
    ) : owesDirection ? (
      <>
        <span className="text-body font-semibold text-ink">Still owed</span>
        <span className="flex items-center gap-1 text-body font-bold tnum text-owe">
          {fmtMoney(state.explanation.canonicalTransferCents, currency)}
          <ChevronRight className="h-4 w-4" aria-hidden />
        </span>
      </>
    ) : (
      <>
        <span className="text-body font-semibold text-ink">You owe {friendName}</span>
        <Money cents={state.explanation.canonicalSignedCents} currency={currency} signed className="text-body font-bold" />
      </>
    )
  ) : null;
  return (
    <div className="mt-4 w-full border-t border-line pt-3 text-left">
      <h3 className="text-section font-semibold tracking-tight text-ink">{creditor ? `Why ${friendName} owes you` : `Why you owe ${amount}`}</h3>
      {state.state === "loading" ? (
        <p role="status" className="mt-1.5 text-body text-ink-faint">Loading the breakdown…</p>
      ) : state.state === "error" ? (
        <p className="mt-1.5 text-body text-ink-soft">
          The breakdown could not load. <button type="button" onClick={state.retry} className="inline-flex min-h-[var(--control-h-sm)] items-center font-semibold text-accent">Try again</button>
        </p>
      ) : (
        <>
          {state.explanation.entries.length === 0 ? (
            <p className="mt-1.5 text-body text-ink-faint">No matching records.</p>
          ) : (
            <ul className="mt-1.5 space-y-1.5">
              {state.explanation.entries.map((entry) => (
                <ExplanationRow key={`${entry.kind}-${entry.id ?? entry.title}`} entry={entry} currency={currency} owesDirection={owesDirection} creditor={creditor} />
              ))}
            </ul>
          )}
          {creditor ? (
            <Link prefetch={false} href={groupHref} className={`${summaryClass} text-left transition-colors hover:bg-owed-soft`}>
              {summary}
            </Link>
          ) : owesDirection ? (
            offline ? (
              <Link prefetch={false} href={groupHref} className={`${summaryClass} text-left transition-colors hover:bg-owe-soft`}>
                {summary}
              </Link>
            ) : (
              <button type="button" onClick={onSettle} className={`${summaryClass} text-left transition-colors hover:bg-owe-soft`}>
                {summary}
              </button>
            )
          ) : (
            <div className={summaryClass}>{summary}</div>
          )}
          {state.explanation.relatedEntries && state.explanation.relatedEntries.length > 0 && (
            <div className="mt-3 border-t border-line pt-2">
              <p className="text-meta font-semibold text-ink-faint">Supporting {state.explanation.groupName ?? "group"} activity (included above)</p>
              <ul className="mt-1 space-y-1.5">
                {state.explanation.relatedEntries.map((entry) => (
                  <ExplanationRow key={`related-${entry.kind}-${entry.id ?? entry.title}`} entry={entry} currency={currency} owesDirection={owesDirection} creditor={creditor} supporting />
                ))}
              </ul>
            </div>
          )}
          {state.explanation.disclosures.length > 0 && (
            <ul className="mt-1.5 space-y-0.5 text-meta text-ink-faint">
              {state.explanation.disclosures.map((disclosure) => <li key={disclosure}>{disclosure}</li>)}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function ExplanationRow({ entry, currency, owesDirection, creditor = false, supporting = false }: {
  entry: BalanceExplanationEntry;
  currency: string;
  owesDirection: boolean;
  creditor?: boolean;
  supporting?: boolean;
}) {
  const Icon = entry.kind === "expense" ? Receipt : entry.kind === "repayment" ? CreditCard : Scale;
  const contribution = creditor || !owesDirection ? entry.signedCents : -entry.signedCents;
  const contributionTone = toneForContribution(contribution, creditor);
  const content = (
    <>
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-subtle text-ink-soft">
        <Icon className="h-4 w-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-row font-medium text-ink">{entry.title}</span>
        <span className="block break-words text-meta text-ink-faint">{entry.detail}</span>
      </span>
      {supporting ? (
        <span className="shrink-0 whitespace-nowrap text-body font-medium text-ink-soft">{supportingAmountLabel(entry, currency)}</span>
      ) : owesDirection || creditor ? (
        <span className={`tnum shrink-0 text-body font-semibold ${contributionTone}`}>
          {contribution > 0 ? "+" : contribution < 0 ? "−" : ""}{fmtMoney(Math.abs(contribution), currency)}
        </span>
      ) : (
        <Money cents={entry.signedCents} currency={currency} signed className="shrink-0 text-body font-semibold" />
      )}
      {entry.href && <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />}
    </>
  );
  const className = "flex w-full items-center gap-3 rounded-xl border border-line bg-card px-3 py-2.5 text-left transition-colors hover:bg-subtle";
  const href = entry.href
    ? entry.href.startsWith("/groups/")
      ? `${entry.href}${entry.href.includes("?") ? "&" : "?"}from=home`
      : entry.href
    : null;
  return href ? (
    <li><Link prefetch={false} href={href} className={className}>{content}</Link></li>
  ) : (
    <li><div className={className}>{content}</div></li>
  );
}

function supportingAmountLabel(entry: BalanceExplanationEntry, currency: string): string {
  const value = fmtMoney(Math.abs(entry.signedCents), currency);
  if (entry.kind === "expense") return `${entry.signedCents < 0 ? "Your share" : "You lent"} ${value}`;
  if (entry.kind === "repayment") return `${entry.signedCents < 0 ? "Payment" : "You paid"} ${value}`;
  if (entry.kind === "simplification") return `Share ${value}`;
  return `Adjustment ${value}`;
}

function toneForContribution(cents: number, creditor = false): string {
  if (cents === 0) return "text-ink-faint";
  if (creditor) return cents > 0 ? "text-owed" : "text-owe";
  return cents > 0 ? "text-owe" : "text-owed";
}

function GroupChips({ groups, error, onRetry, hasDirectBalances, directNets, emptyAccount, loading = false }: {
  groups: Group[] | null;
  error: string | null;
  onRetry: () => void;
  hasDirectBalances: boolean;
  directNets: [string, number][];
  emptyAccount: boolean;
  loading?: boolean;
}) {
  if (loading) {
    return (
      <nav aria-label="Your groups" className="mb-2.5 flex flex-wrap gap-2 md:hidden">
        {[...Array(3)].map((_, i) => <div key={i} className="skeleton h-11 w-32 shrink-0 rounded-full" />)}
      </nav>
    );
  }
  if (groups === null && error) {
    return (
      <p role="alert" className="mb-2.5 text-body text-ink-soft md:hidden">
        Your groups could not load. <button type="button" onClick={onRetry} className="inline-flex min-h-[var(--control-h-sm)] items-center font-semibold text-accent">Try again</button>
      </p>
    );
  }
  return (
    <nav aria-label="Your groups" className="mb-2.5 flex flex-wrap gap-2 md:hidden">
      {hasDirectBalances && directNets.length > 0 && (
        <Link
          prefetch={false}
          href="/balances"
          aria-label={`Direct balance, ${directNets.map(([cur, amt]) => `${amt > 0 ? "you're owed" : "you owe"} ${fmtMoney(Math.abs(amt), cur)}`).join(", ")}`}
          className="inline-flex min-h-[var(--control-h)] max-w-full shrink-0 items-center gap-2 rounded-full border border-line bg-card px-3.5 text-body shadow-card focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          <span className="min-w-0 font-medium">Direct</span>
          <span aria-hidden className="tnum shrink-0 font-semibold">
            {directNets.map(([cur, amt], index) => (
              <span key={cur} className={amt > 0 ? "text-owed" : "text-owe"}>
                {index > 0 && <span className="text-ink-faint"> · </span>}
                <span aria-hidden>{amt > 0 ? "+" : "−"}</span>{fmtMoney(Math.abs(amt), cur)}{directNets.length > 1 ? ` ${cur}` : ""}
              </span>
            ))}
          </span>
        </Link>
      )}
      {groups === null ? (
        [...Array(3)].map((_, i) => <div key={i} className="skeleton h-11 w-32 shrink-0 rounded-full" />)
      ) : groups.length === 0 ? (
        emptyAccount ? null : (
        <Link prefetch={false} href="/groups" className="inline-flex min-h-[var(--control-h)] shrink-0 items-center gap-1.5 rounded-full bg-accent px-3.5 text-body font-semibold text-on-accent shadow-card">
          <Users className="h-4 w-4" /> Create a group
        </Link>
        )
      ) : (
        groups.map((g) => (
          <Link
            key={g.id}
            href={`/groups/${g.id}`}
            aria-label={`${g.name}, ${g.myNetCents === 0
              ? (g.unitNets?.some((unit) => unit.netCents !== 0 || unit.owesCents > 0 || unit.owedCents > 0) ? "money settled, units open" : "settled")
              : `${g.myNetCents > 0 ? "you're owed" : "you owe"} ${fmtMoney(Math.abs(g.myNetCents), g.currency)}`}`}
            className={`group-hue-${g.id % 6} inline-flex min-h-[var(--control-h)] max-w-full shrink-0 items-center gap-2 rounded-full border border-line bg-card px-3.5 text-body shadow-card focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent`}
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--group-color)]" aria-hidden />
            <span className="min-w-0 truncate font-medium">{g.name}</span>
            <span aria-hidden className={`tnum shrink-0 font-semibold ${g.myNetCents > 0 ? "text-owed" : g.myNetCents < 0 ? "text-owe" : "text-ink-faint"}`}>
              <GroupNet cents={g.myNetCents} currency={g.currency} unitNets={g.unitNets} compact />
            </span>
          </Link>
        ))
      )}
    </nav>
  );
}

function SkeletonRows({ n }: { n: number }) {
  return (
    <div className="space-y-2 px-4 py-3">
      {[...Array(n)].map((_, i) => (
        <div key={i} className="skeleton h-10 w-full" />
      ))}
    </div>
  );
}
