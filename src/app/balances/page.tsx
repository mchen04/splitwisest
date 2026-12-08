"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Copy, MessageSquare, UserPlus, UserMinus, HandCoins, Scale, Receipt, Bell, X, Search, UserRound, Users } from "lucide-react";
import { api, ApiClientError, fmtMoney, fmtTime, patchReadCache, useApiData, useFormState, useMe } from "@/lib/client";
import { AppShell, useOffline } from "@/components/shell";
import {
  Card, CardHeader, EmptyState, Button, Avatar, Modal, Field, Input, Menu, MenuItem, IconButton,
  RowMeta, toast, confirmAction,
} from "@/components/ui";
import { FriendBalanceRow, sortByUrgency, useRemind, type FriendWithBalances } from "@/components/friend-balances";
import type { FriendObligation } from "@/lib/balances";
import { TARGET_ROW_CLASS, positiveRecordId, rowMatchesId } from "@/components/ai-chat/record-targets";

const DirectPaymentsModal = dynamic(() => import("@/components/direct-payments-modal").then((m) => m.DirectPaymentsModal));
const DirectSettleModal = dynamic(() => import("@/components/direct-settle-modal").then((m) => m.DirectSettleModal));

const BALANCES_MODULE_PRELOADS = [
  () => import("@/components/direct-payments-modal"),
  () => import("@/components/direct-settle-modal"),
];
const balancesModulesPreloaded = new Set<() => Promise<unknown>>();
function preloadBalancesModules() {
  for (const load of BALANCES_MODULE_PRELOADS) {
    if (balancesModulesPreloaded.has(load)) continue;
    balancesModulesPreloaded.add(load);
    void load().catch(() => { balancesModulesPreloaded.delete(load); });
  }
}

interface Friend {
  id: number;
  displayName: string;
  username: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
  canRemoveFriend: boolean;
}

interface FriendRequest {
  id: number;
  userId: number;
  displayName: string;
  username: string;
  createdAt: string;
}

interface Nudge {
  id: number;
  fromId: number;
  fromName: string;
  groupName: string | null;
  note: string;
  seen: boolean;
  createdAt: string;
}

interface FriendsFeed {
  friends: Friend[];
  incomingRequests: FriendRequest[];
  outgoingRequests: FriendRequest[];
  myInviteCode: string;
}

export default function BalancesPage() {
  return <Suspense><BalancesFeed /></Suspense>;
}

function BalancesFeed() {
  const router = useRouter();
  const params = useSearchParams();
  const targetFriendRequestId = positiveRecordId(params.get("friendRequest"));
  const focusedRequest = useRef<number | null>(null);
  const { data, error: friendsError, reload, reloadFresh } = useApiData<FriendsFeed>("/api/friends");
  const friends = data?.friends ?? null;
  const incomingRequests = data?.incomingRequests ?? [];
  const outgoingRequests = data?.outgoingRequests ?? [];
  const inviteCode = data?.myInviteCode ?? "";
  const [addOpen, setAddOpen] = useState(false);
  const [code, setCode] = useState("");
  const codeRef = useRef<HTMLInputElement>(null);
  const [settle, setSettle] = useState<{ friendId: number; key?: string; sign: -1 | 1 } | null>(null);
  const [historyFriend, setHistoryFriend] = useState<Friend | null>(null);
  const [query, setQuery] = useState("");
  const me = useMe();
  const offline = useOffline();
  const { error, setError, busy, run } = useFormState();
  const { remind, sentTo } = useRemind();
  useEffect(() => {
    if (addOpen && error) codeRef.current?.focus();
  }, [addOpen, error]);

  const { data: nudgeData, reload: reloadNudges } =
    useApiData<{ nudges: Nudge[] }>("/api/nudges");
  const reminders = (nudgeData?.nudges ?? []).filter((n) => !n.seen);
  const filteredFriends = (friends ?? []).filter((f) => {
    const q = query.trim().toLowerCase();
    return !q || f.displayName.toLowerCase().includes(q) || f.username.toLowerCase().includes(q);
  });
  const activeFriends = sortByUrgency(filteredFriends.filter((f) => f.obligations.length > 0));
  const settledFriends = filteredFriends.filter((f) => f.obligations.length === 0);
  const settleFriend = friends?.find((friend) => friend.id === settle?.friendId) ?? null;
  const attention = incomingRequests.length + outgoingRequests.length + reminders.length;
  const isTotallyEmpty = friends !== null && friends.length === 0 && incomingRequests.length === 0 && outgoingRequests.length === 0;

  useEffect(() => {
    if (targetFriendRequestId === null || !data || focusedRequest.current === targetFriendRequestId) return;
    const element = document.getElementById(`friend-request-${targetFriendRequestId}`);
    if (!element) return;
    focusedRequest.current = targetFriendRequestId;
    element.scrollIntoView({ block: "center" });
    element.focus({ preventScroll: true });
  }, [targetFriendRequestId, data]);

  async function dismissReminder(id: number) {
    try {
      await api(`/api/nudges/${id}`, { method: "DELETE" });
      patchReadCache<{ nudges: Nudge[] }>("/api/nudges", (current) => ({
        ...current,
        nudges: current.nudges.filter((nudge) => nudge.id !== id),
      }));
    } catch {
      // The reminder stays; the next refresh shows it again.
    }
  }

  function addFriend(e: React.FormEvent) {
    e.preventDefault();
    run(async () => {
      const match = code.trim().match(/[?&]invite=([^&#\s]+)/);
      const rawCode = match?.[1] ?? code.trim();
      let inviteCode = rawCode;
      try { inviteCode = decodeURIComponent(rawCode); } catch {}
      const r = await api<{ status: string; displayName: string }>("/api/friends", { body: { code: inviteCode } });
      setCode(""); setAddOpen(false);
      toast(r.status === "accepted" ? `You and ${r.displayName} are now friends` : `Friend request sent to ${r.displayName}`);
      reload();
    }, "Could not add friend");
  }

  async function respondRequest(request: FriendRequest, action: "accept" | "decline" | "cancel") {
    try {
      await api("/api/friends/requests", { body: { requestId: request.id, action } });
      if (action === "accept") {
        patchReadCache<FriendsFeed>("/api/friends", (current) => ({
          ...current,
          incomingRequests: current.incomingRequests.filter((item) => item.id !== request.id),
          friends: current.friends.some((friend) => friend.id === request.userId) ? current.friends : [
            ...current.friends,
            {
              id: request.userId,
              displayName: request.displayName,
              username: request.username,
              obligations: [],
              netByCurrency: {},
              canRemoveFriend: true,
            },
          ],
        }));
        toast(`You and ${request.displayName} are now friends`);
        reloadFresh();
        return;
      }
      patchReadCache<FriendsFeed>("/api/friends", (current) => ({
        ...current,
        incomingRequests: action === "decline" ? current.incomingRequests.filter((item) => item.id !== request.id) : current.incomingRequests,
        outgoingRequests: action === "cancel" ? current.outgoingRequests.filter((item) => item.id !== request.id) : current.outgoingRequests,
      }));
    } catch (err) {
      toast(err instanceof ApiClientError ? err.message : "Could not update request", { tone: "error" });
    }
  }

  function copyInviteLink() {
    const link = `${window.location.origin}/signup?invite=${inviteCode}`;
    navigator.clipboard.writeText(link)
      .then(() => toast("Invite link copied. Anyone who signs up with it becomes your friend."))
      .catch(() => toast("Could not copy the invite link. Try again.", { tone: "error" }));
  }

  async function removeFriend(f: Friend) {
    if (!(await confirmAction({
      title: `Remove ${f.displayName}?`,
      message: "You will need an invite code to reconnect.",
      confirmLabel: "Remove friend",
      danger: true,
    }))) return;
    try {
      await api("/api/friends", { method: "DELETE", body: { friendId: f.id } });
      toast(`${f.displayName} removed from friends`);
      patchReadCache<FriendsFeed>("/api/friends", (current) => ({
        ...current,
        friends: current.friends.filter((friend) => friend.id !== f.id),
      }));
    } catch (err) {
      toast(err instanceof ApiClientError ? err.message : "Could not remove friend", { tone: "error" });
    }
  }

  const friendMenu = (f: Friend) => {
    const theyOweMe = f.obligations.some((item) => item.kind !== "unit" && item.netCents > 0);
    return (
      <Menu label={`More actions for ${f.displayName}`} size="sm">
        {theyOweMe && (
          <MenuItem icon={<HandCoins className="h-4 w-4" />} onPointerEnter={preloadBalancesModules} onFocus={preloadBalancesModules} onClick={() => setSettle({ friendId: f.id, sign: 1 })} disabled={offline}>Record payment received</MenuItem>
        )}
        <MenuItem icon={<Receipt className="h-4 w-4" />} onPointerEnter={preloadBalancesModules} onFocus={preloadBalancesModules} onClick={() => setHistoryFriend(f)}>Payment history</MenuItem>
        <MenuItem icon={<MessageSquare className="h-4 w-4" />} onClick={() => router.push(`/chat?dm=${f.id}`)}>Chat</MenuItem>
        <MenuItem icon={<UserRound className="h-4 w-4" />} onClick={() => router.push(`/people/${f.id}`)}>View profile</MenuItem>
        {f.canRemoveFriend && (
          <MenuItem icon={<UserMinus className="h-4 w-4" />} danger onClick={() => removeFriend(f)} disabled={offline}>Remove friend</MenuItem>
        )}
      </Menu>
    );
  };

  const renderRows = (list: Friend[]) => list.map((f) => (
    <FriendBalanceRow
      key={f.id}
      friend={f}
      showUsername
      onSettle={(friend: FriendWithBalances, key) => setSettle({ friendId: friend.id, key, sign: -1 })}
      onRemind={remind}
      reminded={sentTo === f.id}
      menu={friendMenu(f)}
      offline={offline}
    />
  ));

  return (
    <AppShell title="Friends">
      <div className="mb-3 flex min-h-[var(--control-h)] items-center justify-between gap-2 md:shrink-0">
        <p className="min-w-0 truncate px-1 text-meta font-medium text-ink-faint">
          {friends && friends.length > 0 ? `${friends.length} ${friends.length === 1 ? "friend" : "friends"}` : ""}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          <Button variant="secondary" onClick={copyInviteLink} disabled={!inviteCode} aria-label="Copy invite link" className="max-sm:!px-2.5">
            <Copy className="h-4 w-4" /> <span>Copy invite link</span>
          </Button>
          {!isTotallyEmpty && (
            <Button variant={friends?.length === 0 ? "secondary" : "primary"} onClick={() => { setAddOpen(true); setError(null); }} disabled={offline} aria-label="Add friend">
              <UserPlus className="h-4 w-4" /> Add friend
            </Button>
          )}
        </div>
      </div>

      {!isTotallyEmpty && (
        <div className="relative mb-3 md:shrink-0">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-faint" aria-hidden />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search friends"
            aria-label="Search friends"
            className="pl-9 shadow-card"
          />
        </div>
      )}

      {attention > 0 && (
        <Card className="mb-3 md:shrink-0">
          <CardHeader title="Requests and reminders" meta={attention} />
          <ul className="divide-y divide-line">
            {incomingRequests.map((r) => (
              <li
                key={`in-${r.id}`}
                id={`friend-request-${r.id}`}
                tabIndex={rowMatchesId(r, targetFriendRequestId) ? -1 : undefined}
                className={`flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 focus-visible:outline-none ${rowMatchesId(r, targetFriendRequestId) ? TARGET_ROW_CLASS : ""}`}
              >
                <Avatar name={r.displayName} />
                <span className="min-w-0 flex-1 basis-48">
                  <span className="block text-body">
                    <Link href={`/people/${r.userId}`} className="font-semibold hover:text-accent-dark hover:underline">{r.displayName}</Link> wants to be friends
                  </span>
                  <RowMeta>@{r.username}</RowMeta>
                </span>
                <div className="ml-auto flex gap-2">
                  <Button size="sm" variant="ghost" className="!bg-accent-soft !text-accent-dark hover:!bg-accent/20" onClick={() => respondRequest(r, "accept")} disabled={offline}>Accept</Button>
                  <Button size="sm" variant="secondary" onClick={() => respondRequest(r, "decline")} disabled={offline}>Decline</Button>
                </div>
              </li>
            ))}
            {reminders.map((n) => {
              const fromId = Number(n.fromId);
              const from = Number.isFinite(fromId) ? friends?.find((f) => f.id === fromId) : undefined;
              const iOwe = from?.obligations.some((o) => o.kind !== "unit" && o.netCents < 0);
              const singleDebt = from?.obligations.filter((o) => o.kind !== "unit" && o.netCents < 0) ?? [];
              const debt = singleDebt.length === 1 ? singleDebt[0] : null;
              return (
                <li key={`n-${n.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-owe-soft text-owe"><Bell className="h-4 w-4" aria-hidden /></span>
                  <span className="min-w-0 flex-1 basis-48">
                    <span className="block text-body">
                      <strong>{n.fromName}</strong> reminded you to settle up{n.groupName ? <span className="text-ink-faint"> in {n.groupName}</span> : ""}
                    </span>
                    {n.note && <span className="block text-body text-ink-soft">“{n.note}”</span>}
                    <RowMeta>{fmtTime(n.createdAt)}</RowMeta>
                  </span>
                  <span className="ml-auto flex items-center gap-1">
                    {iOwe && from && (
                      debt ? (
                        <button
                          type="button"
                          onClick={() => setSettle({ friendId: from.id, sign: -1 })}
                          onPointerEnter={preloadBalancesModules}
                          onFocus={preloadBalancesModules}
                          disabled={offline}
                          className="inline-flex min-h-[var(--control-h-sm)] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-xl border border-transparent bg-accent-soft px-2.5 py-1.5 text-body font-semibold text-accent-dark transition-colors hover:bg-accent hover:text-on-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          <HandCoins className="h-4 w-4" /> Record {fmtMoney(Math.abs(debt.netCents), debt.currency)}
                        </button>
                      ) : (
                        <Link href={`/people/${from.id}`}>
                          <Button size="sm" variant="secondary">View balance</Button>
                        </Link>
                      )
                    )}
                    <IconButton size="sm" label="Dismiss reminder" onClick={() => dismissReminder(n.id)} disabled={offline}>
                      <X className="h-4 w-4" />
                    </IconButton>
                  </span>
                </li>
              );
            })}
            {outgoingRequests.map((r) => (
              <li
                key={`out-${r.id}`}
                id={`friend-request-${r.id}`}
                tabIndex={rowMatchesId(r, targetFriendRequestId) ? -1 : undefined}
                className={`flex items-center gap-3 px-4 py-2.5 focus-visible:outline-none ${rowMatchesId(r, targetFriendRequestId) ? TARGET_ROW_CLASS : ""}`}
              >
                <Avatar name={r.displayName} />
                <span className="min-w-0 flex-1">
                  <span className="block text-body">
                    Request sent to <Link href={`/people/${r.userId}`} className="font-semibold hover:text-accent-dark hover:underline">{r.displayName}</Link>
                  </span>
                  <RowMeta>@{r.username} · waiting for them to accept</RowMeta>
                </span>
                <Button size="sm" variant="secondary" onClick={() => respondRequest(r, "cancel")} disabled={offline}>Cancel</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div className="space-y-3 md:min-h-0 md:flex-1 md:overflow-y-auto">
        {friendsError && friends === null ? (
          <Card>
            <EmptyState
              icon={<Scale className="h-6 w-6" />}
              title="Could not load friends"
              hint={friendsError}
              action={<Button variant="secondary" onClick={reload}>Try again</Button>}
            />
          </Card>
        ) : friends === null ? (
          <Card className="space-y-2 p-3">{[...Array(3)].map((_, i) => <div key={i} className="skeleton h-12 w-full" />)}</Card>
        ) : friends.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Users className="h-6 w-6" />}
              title="No friends yet"
              hint="Copy your invite link, or add a friend with their code."
              action={<Button onClick={() => setAddOpen(true)} disabled={offline}><UserPlus className="h-4 w-4" /> Add friend</Button>}
            />
          </Card>
        ) : filteredFriends.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="No matching friends"
              hint="Try a different name or username."
            />
          </Card>
        ) : (
          <>
            {activeFriends.length > 0 && (
              <Card>
                <section aria-label="Active balances">
                  <CardHeader title="Active balances" meta={activeFriends.length} />
                  <ul className="divide-y divide-line">{renderRows(activeFriends)}</ul>
                </section>
              </Card>
            )}
            {settledFriends.length > 0 && (
              <Card>
                <section aria-label="Settled up">
                  <CardHeader title="Settled up" meta={settledFriends.length} />
                  <ul className="divide-y divide-line">{renderRows(settledFriends)}</ul>
                </section>
              </Card>
            )}
          </>
        )}
      </div>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add a friend">
        <form onSubmit={addFriend} className="space-y-3">
          <Field label="Friend's invite link or code" hint={error ? undefined : "They can find it by tapping Copy invite link on their Friends page."}>
            <Input ref={codeRef} value={code} onChange={(e) => setCode(e.target.value)} placeholder="Paste an invite link or code" required data-autofocus autoCapitalize="off" autoCorrect="off" spellCheck={false} aria-invalid={error ? true : undefined} aria-describedby={error ? "add-friend-error" : undefined} />
          </Field>
          {error && <p id="add-friend-error" role="alert" className="rounded-xl bg-danger-soft px-3.5 py-2.5 text-body text-danger">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button type="submit" busy={busy} disabled={offline || !code.trim()}>Send request</Button>
          </div>
        </form>
      </Modal>

      {settleFriend && (
        <DirectSettleModal
          friend={settleFriend}
          preferredSign={settle?.sign}
          initialKey={settle?.key}
          onClose={() => setSettle(null)}
          onSaved={() => { reload(); reloadNudges(); }}
        />
      )}

      {me && historyFriend && (
        <DirectPaymentsModal
          friend={historyFriend}
          meId={me.id}
          onClose={() => setHistoryFriend(null)}
          onChanged={reload}
        />
      )}
    </AppShell>
  );
}
