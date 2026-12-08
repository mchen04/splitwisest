"use client";

import { Suspense, use, useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft, Bell, ChevronRight, HandCoins, MessageSquare, Receipt, Search, UserMinus, UserPlus, Users, X,
} from "lucide-react";
import { api, ApiClientError, fmtDate, fmtMoney, patchReadCache, useApiData, useMe } from "@/lib/client";
import { formatUnitAmount } from "@/lib/units";
import { obligationKey } from "@/lib/obligation-key";
import { AppShell, useOffline } from "@/components/shell";
import { Avatar, Button, Card, CardHeader, Chip, EmptyState, IconButton, Input, Menu, MenuItem, RowMeta, RowTitle, confirmAction, toast } from "@/components/ui";
import type { PersonProfile } from "@/lib/people";
import { parsePersonQuery } from "@/components/deep-links";

const DirectPaymentsModal = dynamic(() => import("@/components/direct-payments-modal").then((m) => m.DirectPaymentsModal));
const DirectSettleModal = dynamic(() => import("@/components/direct-settle-modal").then((m) => m.DirectSettleModal));

const PERSON_MODULE_PRELOADS = [
  () => import("@/components/direct-payments-modal"),
  () => import("@/components/direct-settle-modal"),
];
const personModulesPreloaded = new Set<() => Promise<unknown>>();
function preloadPersonModules() {
  for (const load of PERSON_MODULE_PRELOADS) {
    if (personModulesPreloaded.has(load)) continue;
    personModulesPreloaded.add(load);
    void load().catch(() => { personModulesPreloaded.delete(load); });
  }
}

const relationshipLabel: Record<PersonProfile["relationship"], string> = {
  self: "You",
  friend: "Friend",
  "shared-group": "Shared group member",
  pending: "Pending request",
  none: "Not available",
};

function PersonQuery({ onQuery }: { onQuery: (searchParams: URLSearchParams) => void }) {
  const searchParams = useSearchParams();
  useEffect(() => onQuery(searchParams), [searchParams, onQuery]);
  return null;
}

export default function PersonPage({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = use(params);
  const me = useMe();
  const offline = useOffline();
  const { data, error: profileError, status: profileStatus, reload, reloadFresh } = useApiData<{ profile: PersonProfile }>(`/api/people/${userId}`);
  const [settleSign, setSettleSign] = useState<-1 | 1 | null>(null);
  const [settleKey, setSettleKey] = useState<string | undefined>(undefined);
  const [paymentsOpen, setPaymentsOpen] = useState(false);
  const [paymentFocusId, setPaymentFocusId] = useState<number | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");

  const profile = data?.profile ?? null;
  const isSelf = profile?.relationship === "self";
  const isPending = profile?.relationship === "pending";
  const hasSharedHistory = (profile?.recentExpenses.length ?? 0) + (profile?.recentPayments.length ?? 0) > 0;
  const heroDebt = profile ? primaryDebtFor(profile) : null;
  const heroDebtKey = heroDebt ? obligationKey(heroDebt) : null;

  const applyQuery = useCallback((searchParams: URLSearchParams) => {
    const target = parsePersonQuery(searchParams);
    if (!target.clearQuery || target.paymentId === null) return;
    setPaymentFocusId(target.paymentId);
    setPaymentsOpen(true);
    window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function sendFriendRequest() {
    if (!profile) return;
    setActionNote(null);
    try {
      await api("/api/friends", { body: { userId: profile.person.id } });
      toast(`Friend request sent to ${profile.person.displayName}`);
      reload();
    } catch {
      setActionNote("Could not send friend request.");
    }
  }

  async function respondRequest(action: "accept" | "decline" | "cancel") {
    if (!profile?.request) return;
    try {
      await api("/api/friends/requests", { body: { requestId: profile.request.id, action } });
      reload();
    } catch (err) {
      setActionNote(err instanceof ApiClientError ? err.message : "Could not update request");
    }
  }

  async function nudge() {
    if (!profile) return;
    try {
      await api("/api/nudges", { body: { toId: profile.person.id, groupId: profile.canChat ? null : profile.sharedGroups[0]?.id ?? null } });
      toast(`Reminder sent to ${profile.person.displayName.split(" ")[0]}`);
    } catch (err) {
      setActionNote(err instanceof ApiClientError ? err.message : "Could not send nudge");
    }
  }

  async function removeFriend() {
    if (!profile || !(await confirmAction({
      title: `Remove ${profile.person.displayName}?`,
      message: "You will need an invite code to reconnect.",
      confirmLabel: "Remove friend",
      danger: true,
    }))) return;
    try {
      const result = await api<{ ok: true; relationship: "shared-group" | "none" }>("/api/friends", {
        method: "DELETE",
        body: { friendId: profile.person.id },
      });
      if (result.relationship === "shared-group") {
        patchReadCache<{ profile: PersonProfile }>(`/api/people/${userId}`, (current) => ({
          ...current,
          profile: {
            ...current.profile,
            relationship: "shared-group",
            request: null,
            canChat: false,
            canSettleDirectly: false,
            canRemoveFriend: false,
            canRequestFriend: true,
            canNudge: true,
            recentPayments: current.profile.recentPayments.filter((payment) => payment.groupId !== null),
          },
        }));
      }
      reloadFresh();
    } catch (err) {
      setActionNote(err instanceof ApiClientError ? err.message : "Could not remove friend");
    }
  }

  if (profileStatus === 404) {
    return (
      <AppShell>
        <Card>
          <EmptyState
            title="Profile not available"
            hint="You can only view yourself, friends, pending requests, and people who share a group with you."
            action={<Link href="/balances"><Button variant="secondary"><ArrowLeft className="h-4 w-4" /> Friends</Button></Link>}
          />
        </Card>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <Suspense fallback={null}>
        <PersonQuery onQuery={applyQuery} />
      </Suspense>
      {profile ? (
        <>
          <Card className="mb-3 px-4 py-4 md:shrink-0">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-3">
              <span className="rounded-full bg-paper p-1 ring-1 ring-line">
                <Avatar name={profile.person.displayName} size="lg" />
              </span>
              <div className="min-w-0 flex-1 basis-40">
                <h1 className="truncate text-title font-bold tracking-tight text-ink">{profile.person.displayName}</h1>
                <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 truncate text-meta text-ink-faint">@{profile.person.username}</span>
                  <Chip tone={profile.relationship === "friend" ? "accent" : "neutral"}>{relationshipLabel[profile.relationship]}</Chip>
                </div>
              </div>
              <ProfileActions profile={profile} offline={offline} onSettle={(sign) => { setSettleKey(undefined); setSettleSign(sign); }} onPayments={() => setPaymentsOpen(true)} onNudge={nudge} onRemove={removeFriend} onRequest={sendFriendRequest} />
            </div>
          </Card>

          {actionNote && <div role="status" className="mb-3 rounded-xl bg-subtle px-3.5 py-2.5 text-body text-ink-soft">{actionNote}</div>}

          {isSelf && (
            <Card className="mb-3 px-4 py-4">
              <p className="text-row font-semibold text-ink">Your account</p>
              <p className="mt-1 text-body text-ink-soft">
                Your balances and shared expenses live on Home. Update your name, password, and notifications in Settings.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Link href="/"><Button>Go to Home</Button></Link>
                <Link href="/settings"><Button variant="secondary">Settings</Button></Link>
              </div>
            </Card>
          )}

          {profile.request && (
            <Card className="mb-3 px-4 py-3">
              <div className="flex flex-wrap items-center gap-3">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent-dark">
                  <UserPlus className="h-4 w-4" aria-hidden />
                </span>
                <p className="min-w-0 flex-1 text-body">
                  {profile.request.direction === "incoming"
                    ? `${profile.person.displayName} sent you a friend request.`
                    : `Your friend request is pending.`}
                </p>
                {profile.request.direction === "incoming" ? (
                  <>
                    <Button size="sm" onClick={() => respondRequest("accept")} disabled={offline}>Accept</Button>
                    <Button size="sm" variant="secondary" onClick={() => respondRequest("decline")} disabled={offline}>Decline</Button>
                  </>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => respondRequest("cancel")} disabled={offline}>Cancel</Button>
                )}
              </div>
            </Card>
          )}

          {!isSelf && !isPending && <div className="grid grid-cols-1 gap-3 lg:min-h-0 lg:flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)]">
            {/* On a phone the balance comes first: it is why most people open a profile. */}
            <aside className="order-first space-y-3 lg:order-none lg:col-start-2 lg:row-start-1">
              <Card>
                <CardHeader title="Balance" />
                {profile.obligations.length === 0 ? (
                  <p className="px-4 py-3 text-body text-ink-faint">You&rsquo;re all settled up.</p>
                ) : (
                  <ul className="divide-y divide-line">
                    {profile.obligations.map((item) => {
                      const owe = item.netCents < 0;
                      const isUnit = item.kind === "unit";
                      const amount = isUnit && item.unitName
                        ? formatUnitAmount(Math.abs(item.netCents), item.unitName)
                        : fmtMoney(Math.abs(item.netCents), item.currency);
                      const canSettleThis = profile.canSettleDirectly || item.groupId !== null;
                      const isHeroDebt = heroDebtKey === obligationKey(item);
                      return (
                        <li key={obligationKey(item)} className="flex min-h-[var(--row-h)] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                          <span className="min-w-0 flex-1">
                            <span className={`block text-meta font-semibold ${owe ? "text-owe" : "text-owed"}`}>{owe ? "You owe" : "Owes you"}</span>
                            <span className={`tnum block text-amount font-bold tracking-tight ${owe ? "text-owe" : "text-owed"}`}>
                              {amount}
                            </span>
                            <RowMeta>
                              {item.groupName ?? "Direct balance"}{isUnit && item.unitName ? ` · ${item.unitName}` : ""}
                            </RowMeta>
                          </span>
                          {owe && canSettleThis && !isHeroDebt && (
                            isUnit ? (
                              <Button size="sm" variant="secondary" onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} aria-label={`Record ${amount} payment to ${profile.person.displayName}`} onClick={() => { setSettleKey(obligationKey(item)); setSettleSign(-1); }} disabled={offline} title={offline ? "You're offline. Reconnect to record a payment." : undefined}>
                                <HandCoins className="h-4 w-4" /> Record {amount}
                              </Button>
                            ) : (
                              <button type="button" className="inline-flex min-h-[var(--control-h-sm)] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl bg-accent-soft px-2.5 py-1.5 text-body font-semibold text-accent-dark transition-colors hover:bg-accent hover:text-on-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-45" onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} aria-label={`Record ${amount} payment to ${profile.person.displayName}`} onClick={() => { setSettleKey(obligationKey(item)); setSettleSign(-1); }} disabled={offline} title={offline ? "You're offline. Reconnect to record a payment." : undefined}>
                                <HandCoins className="h-4 w-4" /> Record {amount}
                              </button>
                            )
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Card>
              <Card>
                <CardHeader title="Shared groups" meta={profile.sharedGroups.length} />
                {profile.sharedGroups.length === 0 ? (
                  <p className="px-4 py-3 text-body text-ink-faint">No shared groups.</p>
                ) : (
                  <ul className="divide-y divide-line">
                    {profile.sharedGroups.map((g) => (
                      <li key={g.id}>
                        <Link href={`/groups/${g.id}`} className={`group-hue-${g.id % 6} flex min-h-[var(--row-h)] items-center gap-3 px-4 py-2 transition-colors hover:bg-subtle/60`}>
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--group-soft)] text-[var(--group-ink)]">
                            <Users className="h-4 w-4" aria-hidden />
                          </span>
                          <RowTitle className="min-w-0 flex-1 !font-semibold text-ink">{g.name}</RowTitle>
                          <span className="text-meta text-ink-faint">{g.currency}</span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </aside>
            <div className="space-y-3 lg:col-start-1 lg:row-start-1 lg:min-h-0 lg:overflow-y-auto">
              <Card>
                <CardHeader title="Shared history" />
                {(hasSharedHistory || historyQuery) && <div className="border-b border-line p-3">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" aria-hidden />
                    <Input
                      value={historyQuery}
                      onChange={(e) => setHistoryQuery(e.target.value)}
                      placeholder="Search expenses and payments"
                      aria-label="Search shared history"
                      className="pl-9 pr-11"
                    />
                    {historyQuery && (
                      <IconButton
                        size="sm"
                        onClick={() => setHistoryQuery("")}
                        label="Clear shared history search"
                        className="absolute right-0.5 top-1/2 -translate-y-1/2"
                      >
                        <X className="h-4 w-4" />
                      </IconButton>
                    )}
                  </div>
                </div>}
                <HistoryList profile={profile} meId={me?.id ?? 0} query={historyQuery} onOpenPayments={() => setPaymentsOpen(true)} />
              </Card>
            </div>
          </div>}

          {settleSign !== null && (
            <DirectSettleModal
              initialKey={settleKey}
              friend={{
                id: profile.person.id,
                displayName: profile.person.displayName,
                obligations: profile.obligations,
                netByCurrency: profile.netByCurrency,
              }}
              preferredSign={settleSign}
              onClose={() => setSettleSign(null)}
              onSaved={reload}
            />
          )}
          {me && paymentsOpen && (
            <DirectPaymentsModal
              friend={{ id: profile.person.id, displayName: profile.person.displayName }}
              meId={me.id}
              focusPaymentId={paymentFocusId}
              onClose={() => { setPaymentFocusId(null); setPaymentsOpen(false); }}
              onChanged={reload}
            />
          )}
        </>
      ) : (
        <div className="space-y-4">
          {profileError ? (
            <Card>
              <EmptyState
                title="Could not load profile"
                hint={profileError}
                action={<Button variant="secondary" onClick={reload}>Retry</Button>}
              />
            </Card>
          ) : (
            <>
              <div className="skeleton h-20 w-full rounded-2xl" />
              <div className="skeleton h-64 w-full rounded-2xl" />
            </>
          )}
        </div>
      )}
    </AppShell>
  );
}

function primaryDebtFor(profile: PersonProfile) {
  const moneyObligations = profile.obligations.filter((item) => item.kind !== "unit");
  const theyOweMe = moneyObligations.some((item) => item.netCents > 0);
  if (theyOweMe && profile.canNudge) return null;
  const iOweThem = profile.obligations.some((item) => item.netCents < 0);
  const canSettle = profile.canSettleDirectly || profile.obligations.some((item) => item.groupId !== null);
  if (!(iOweThem && canSettle)) return null;
  const settleableDebts = profile.obligations.filter(
    (item) => item.netCents < 0 && (profile.canSettleDirectly || item.groupId !== null)
  );
  return settleableDebts.find((item) => item.kind !== "unit") ?? settleableDebts[0] ?? null;
}

function ProfileActions({
  profile, offline, onSettle, onPayments, onNudge, onRemove, onRequest,
}: {
  profile: PersonProfile;
  offline: boolean;
  onSettle: (preferredSign: -1 | 1) => void;
  onPayments: () => void;
  onNudge: () => void;
  onRemove: () => void;
  onRequest: () => void;
}) {
  const router = useRouter();
  if (profile.relationship === "self") return null;
  const moneyObligations = profile.obligations.filter((item) => item.kind !== "unit");
  const theyOweMe = moneyObligations.some((item) => item.netCents > 0);
  const iOweThem = profile.obligations.some((item) => item.netCents < 0);
  const canSettle = profile.canSettleDirectly || profile.obligations.some((item) => item.groupId !== null);
  const dmHref = `/chat?dm=${profile.person.id}`;
  const debtAmount = (item: PersonProfile["obligations"][number]) =>
    item.kind === "unit" && item.unitName
      ? formatUnitAmount(Math.abs(item.netCents), item.unitName)
      : fmtMoney(Math.abs(item.netCents), item.currency);
  const primaryDebt = primaryDebtFor(profile);

  // One contextual primary tied to the relationship; everything else overflows.
  let primary: React.ReactNode = null;
  let used = "";
  if (theyOweMe && profile.canNudge) {
    primary = <Button onClick={onNudge} disabled={offline} title={offline ? "You're offline. Reconnect to send a reminder." : undefined}><Bell className="h-4 w-4" /> Remind</Button>; used = "nudge";
  } else if (iOweThem && canSettle && primaryDebt) {
    const amount = debtAmount(primaryDebt);
    primary = <Button variant={primaryDebt.kind === "unit" ? "secondary" : "primary"} onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} aria-label={`Record ${amount} paid to ${profile.person.displayName}`} onClick={() => onSettle(-1)} disabled={offline} title={offline ? "You're offline. Reconnect to record a payment." : undefined}><HandCoins className="h-4 w-4" /> Record {amount} paid to {profile.person.displayName}</Button>; used = "settle";
  } else if (profile.canChat) {
    primary = <Link href={dmHref}><Button><MessageSquare className="h-4 w-4" /> Chat</Button></Link>; used = "chat";
  } else if (profile.canRequestFriend) {
    primary = <Button onClick={onRequest} disabled={offline}><UserPlus className="h-4 w-4" /> Add friend</Button>; used = "request";
  }

  const items: React.ReactNode[] = [];
  if (profile.canChat && used !== "chat") items.push(<MenuItem key="chat" icon={<MessageSquare className="h-4 w-4" />} onClick={() => router.push(dmHref)}>Chat</MenuItem>);
  if (canSettle && iOweThem && used !== "settle") items.push(<MenuItem key="settle" icon={<HandCoins className="h-4 w-4" />} onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} onClick={() => onSettle(-1)} disabled={offline}>Record payment</MenuItem>);
  if (canSettle && theyOweMe) items.push(<MenuItem key="received" icon={<HandCoins className="h-4 w-4" />} onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} onClick={() => onSettle(1)} disabled={offline}>Record payment received</MenuItem>);
  if (profile.canSettleDirectly) items.push(<MenuItem key="pay" icon={<Receipt className="h-4 w-4" />} onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} onClick={onPayments}>Payment history</MenuItem>);
  if (profile.canNudge && used !== "nudge") items.push(<MenuItem key="nudge" icon={<Bell className="h-4 w-4" />} onClick={onNudge} disabled={offline}>Remind</MenuItem>);
  if (profile.canRequestFriend && used !== "request") items.push(<MenuItem key="req" icon={<UserPlus className="h-4 w-4" />} onClick={onRequest} disabled={offline}>Add friend</MenuItem>);
  if (profile.canRemoveFriend) items.push(<MenuItem key="rm" icon={<UserMinus className="h-4 w-4" />} danger onClick={onRemove} disabled={offline}>Remove friend</MenuItem>);

  return (
    <div className="flex items-center gap-2">
      {primary}
      {items.length > 0 && <Menu label={`More actions for ${profile.person.displayName}`}>{items}</Menu>}
    </div>
  );
}

function HistoryList({ profile, meId, query, onOpenPayments }: { profile: PersonProfile; meId: number; query: string; onOpenPayments: () => void }) {
  const normalizedQuery = query.trim().toLowerCase();
  const amountText = (item: { amountCents: number; currency: string; unitId?: number | null; unitName?: string | null }) =>
    item.unitId && item.unitName
      ? formatUnitAmount(item.amountCents, item.unitName)
      : fmtMoney(item.amountCents, item.currency);
  const shareText = (item: { amountCents: number; viewerShareCents: number; payerId: number; currency: string; unitId?: number | null; unitName?: string | null }) => {
    const mine = item.payerId === meId;
    const share = item.viewerShareCents;
    const value = mine ? item.amountCents - share : share;
    if (value <= 0) return { text: "not involved", tone: "text-ink-faint" };
    const formatted = item.unitId && item.unitName ? formatUnitAmount(value, item.unitName) : fmtMoney(value, item.currency);
    return mine
      ? { text: `you lent ${formatted}`, tone: "text-owed" }
      : { text: `your share ${formatted}`, tone: "text-owe" };
  };
  const rows = [
    ...profile.recentExpenses.map((e) => ({ type: "expense" as const, key: `e-${e.id}`, date: e.date, item: e })),
    ...profile.recentPayments.map((p) => ({ type: "payment" as const, key: `p-${p.id}`, date: p.date, item: p })),
  ].filter((row) => {
    if (!normalizedQuery) return true;
    const text = row.type === "expense"
      ? `${row.item.title} ${row.item.groupName} ${row.item.payerName} ${row.item.currency} ${row.item.unitName ?? ""}`
      : `${row.item.payerName} ${row.item.recipientName} ${row.item.groupName ?? "direct"} ${row.item.note} ${row.item.currency} ${row.item.unitName ?? ""}`;
    return text.toLowerCase().includes(normalizedQuery);
  }).sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 30);

  if (rows.length === 0 && !normalizedQuery) {
    return <EmptyState title="No shared history yet" hint="Shared expenses and recorded payments will appear here." />;
  }
  if (rows.length === 0) {
    return <EmptyState icon={<Search className="h-6 w-6" />} title="No matching history" hint="Try a different expense, group, person, note, or currency." />;
  }

  return (
    <ul className="divide-y divide-line">
      {rows.map((row) => {
        if (row.type === "expense") {
          return (
            <li key={row.key}>
              <Link href={`/groups/${row.item.groupId}?expense=${row.item.id}`} className="flex min-h-[var(--row-h)] items-center gap-3 px-4 py-2 transition-colors hover:bg-subtle/60">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-dark">
                  <Receipt className="h-4 w-4" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <RowTitle className="text-ink">{row.item.title}</RowTitle>
                  <RowMeta>
                    {row.item.groupName} · paid by {row.item.payerId === meId ? "you" : row.item.payerName} · {fmtDate(row.item.date)}
                  </RowMeta>
                </span>
                <span className="max-w-[45%] shrink-0 text-right">
                  <span className="tnum block text-body font-semibold">{amountText(row.item)}</span>
                  <span className={`block text-meta font-medium ${shareText(row.item).tone}`}>{shareText(row.item).text}</span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
              </Link>
            </li>
          );
        }
        const paymentBody = (
          <>
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-owed-soft text-owed">
              <HandCoins className="h-4 w-4" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-row text-ink">
                <strong className="font-medium">{row.item.payerId === meId ? "You" : row.item.payerName}</strong> paid{" "}
                <strong className="font-medium">{row.item.recipientId === meId ? "you" : row.item.recipientName}</strong>
              </span>
              <RowMeta>
                {row.item.groupName ?? "Direct"} · {fmtDate(row.item.date)}{row.item.note ? ` · ${row.item.note}` : ""}
              </RowMeta>
            </span>
            <span className={`tnum text-body font-semibold ${row.item.recipientId === meId || row.item.payerId === meId ? "text-owed" : "text-ink"}`}>
              {row.item.recipientId === meId ? "+" : row.item.payerId === meId ? "−" : ""}{amountText(row.item)}
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
          </>
        );
        const paymentClass = "flex w-full min-h-[var(--row-h)] items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-subtle/60";
        return (
          <li key={row.key}>
            {row.item.groupId !== null ? (
              <Link href={`/groups/${row.item.groupId}?tab=balances&payment=${row.item.id}`} className={paymentClass}>
                {paymentBody}
              </Link>
            ) : (
              <button type="button" onClick={onOpenPayments} onPointerEnter={preloadPersonModules} onFocus={preloadPersonModules} className={paymentClass}>
                {paymentBody}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
