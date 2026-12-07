"use client";

import { ReactNode, useState } from "react";
import Link from "next/link";
import { Bell, Check, ChevronRight, HandCoins } from "lucide-react";
import { api, ApiClientError, fmtMoney } from "@/lib/client";
import type { FriendObligation } from "@/lib/balances";
import { obligationKey } from "@/lib/obligation-key";
import { Avatar, Button, RowMeta, RowTitle, toast } from "./ui";
import { formatUnitAmount } from "@/lib/units";

export interface FriendWithBalances {
  id: number;
  displayName: string;
  username?: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
}

/** Friends you owe come first (the action is yours), then by largest balance. */
export function sortByUrgency<T extends FriendWithBalances>(friends: T[]): T[] {
  const weight = (f: T) => {
    const money = f.obligations.filter((o) => o.kind !== "unit");
    const unitOwe = f.obligations.some((o) => o.kind === "unit" && o.netCents < 0);
    return {
      owes: money.some((o) => o.netCents < 0) || unitOwe ? 1 : 0,
      moneyOwe: money.some((o) => o.netCents < 0) ? 1 : 0,
      size: Math.max(0, ...money.map((o) => Math.abs(o.netCents))),
    };
  };
  return [...friends].sort((a, b) =>
    weight(b).owes - weight(a).owes
    || weight(b).moneyOwe - weight(a).moneyOwe
    || weight(b).size - weight(a).size
  );
}

/** Sends a settle-up reminder and confirms it; returns a per-friend "sent" flag. */
export function useRemind() {
  const [sent, setSent] = useState<number | null>(null);
  async function remind(friend: { id: number; displayName: string }) {
    try {
      await api("/api/nudges", { body: { toId: friend.id } });
      setSent(friend.id);
      toast(`Reminder sent to ${friend.displayName.split(" ")[0]}`);
      window.setTimeout(() => setSent((current) => (current === friend.id ? null : current)), 2500);
    } catch (err) {
      toast(err instanceof ApiClientError ? err.message : "Could not send the reminder", { tone: "error" });
    }
  }
  return { remind, sentTo: sent };
}

function ObligationText({ obligation, amount, stacked = false }: { obligation: FriendObligation; amount: string; stacked?: boolean }) {
  const owe = obligation.netCents < 0;
  const label = `${obligation.groupName ?? (obligation.groupId !== null ? "Group" : "Direct")}${obligation.kind === "unit" && obligation.unitName ? ` · ${obligation.unitName}` : ""}`;
  const groupLabel = obligation.groupId !== null ? (
    <Link href={`/groups/${obligation.groupId}?tab=balances`} className="hover:text-accent-dark hover:underline">
      {label}
    </Link>
  ) : (
    <>{label}</>
  );
  const direction = (
    <span className={`whitespace-nowrap font-medium ${owe ? "text-owe" : "text-owed"}`}>
      {owe ? "you owe " : "owes you "}
      <span className="tnum font-bold">{amount}</span>
    </span>
  );
  if (stacked) {
    return (
      <span className="block min-w-0 text-body">
        <span className="block break-words text-meta text-ink-faint">
          {groupLabel}
        </span>
        {direction}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-1 gap-y-0 text-body">
      <span className="min-w-0 break-words text-ink-faint">
        {groupLabel}
      </span>
      <span className="shrink-0 text-ink-faint">·</span>
      {direction}
    </span>
  );
}

export function FriendBalanceRow({
  friend,
  onSettle,
  onRemind,
  reminded,
  menu,
  showUsername = false,
  heroOweKey,
  coveredOweKeys,
  offline = false,
}: {
  friend: FriendWithBalances;
  onSettle: (friend: FriendWithBalances, key: string) => void;
  onRemind: (friend: FriendWithBalances) => void;
  reminded: boolean;
  menu?: ReactNode;
  showUsername?: boolean;
  heroOweKey?: string;
  coveredOweKeys?: ReadonlySet<string>;
  offline?: boolean;
}) {
  const open = friend.obligations.filter((o) => o.netCents !== 0);
  const theyOweMe = open.some((o) => o.netCents > 0);
  const amountText = (o: FriendObligation) => o.kind === "unit" && o.unitName
    ? formatUnitAmount(Math.abs(o.netCents), o.unitName)
    : fmtMoney(Math.abs(o.netCents), o.currency);
  const settleButton = (o: FriendObligation) => {
    const amount = amountText(o);
    const key = `${friend.id}:${obligationKey(o)}`;
    if (heroOweKey === key || coveredOweKeys?.has(key)) {
      return (
        <Link
          href={`/people/${friend.id}`}
          className="inline-flex min-h-[var(--control-h-sm)] shrink-0 items-center gap-0.5 whitespace-nowrap rounded-xl px-2 text-body font-medium text-accent transition-colors hover:bg-accent-soft hover:text-accent-dark"
          aria-label={`View details for ${amount} with ${friend.displayName}`}
        >
          View details
          <ChevronRight className="h-4 w-4" aria-hidden />
        </Link>
      );
    }
    if (o.kind === "unit") {
      return (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => onSettle(friend, obligationKey(o))}
          disabled={offline}
          title={offline ? "You're offline. Reconnect to record a payment." : undefined}
          aria-label={`Record ${amount} payment to ${friend.displayName}`}
        >
          <HandCoins className="h-4 w-4" aria-hidden /> Record {amount}
        </Button>
      );
    }
    return (
      <Button
        type="button"
        size="sm"
        variant="secondary"
        onClick={() => onSettle(friend, obligationKey(o))}
        disabled={offline}
        title={offline ? "You're offline. Reconnect to record a payment." : undefined}
        aria-label={`Record ${amount} payment to ${friend.displayName}`}
      >
        <HandCoins className="h-4 w-4" aria-hidden /> Record {amount}
      </Button>
    );
  };
  return (
    <li className="px-4 py-2 transition-colors hover:bg-subtle/40">
      <div className="flex min-h-[var(--control-h)] items-center justify-between gap-2">
        <Link prefetch={false} href={`/people/${friend.id}`} className="flex min-h-[var(--control-h-sm)] min-w-0 flex-1 items-center gap-3 rounded-lg text-ink hover:text-accent-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" aria-label={`Open ${friend.displayName}'s profile`}>
          <Avatar name={friend.displayName} />
          <span className="min-w-0">
            <RowTitle title={friend.displayName} className="font-semibold">{friend.displayName}</RowTitle>
            {showUsername && friend.username && <RowMeta>@{friend.username}</RowMeta>}
            {open.length === 0 && !showUsername && <RowMeta>Settled up</RowMeta>}
          </span>
        </Link>
        {(open.length === 0 && showUsername) || theyOweMe || menu ? (
          <div className="flex shrink-0 items-center gap-2">
            {open.length === 0 && showUsername && <span className="shrink-0 text-body text-ink-faint">Settled up</span>}
            {theyOweMe && (
              <Button size="sm" variant="secondary" onClick={() => onRemind(friend)} disabled={offline} title={offline ? "You're offline. Reconnect to send a reminder." : undefined} aria-label={`Remind ${friend.displayName} to settle up`}>
                {reminded ? <><Check className="h-4 w-4 text-owed" aria-hidden /> Reminded</> : <><Bell className="h-4 w-4" aria-hidden /> Remind</>}
              </Button>
            )}
            {menu}
          </div>
        ) : null}
      </div>
      {open.length > 0 && (
        <ul className="space-y-2 pl-11 sm:space-y-0.5">
          {open.map((o) => {
            const ownButton = o.netCents < 0;
            return (
              <li key={obligationKey(o)} className={`flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between ${ownButton ? "min-h-[var(--control-h-sm)]" : "py-0.5"}`}>
                <span className="min-w-0 w-full flex-1 sm:w-auto">
                  <ObligationText obligation={o} amount={amountText(o)} stacked={false} />
                </span>
                {ownButton && settleButton(o)}
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}
