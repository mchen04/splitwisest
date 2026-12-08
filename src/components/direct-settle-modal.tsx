"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { api, fmtMoney, patchReadCache, todayStr, useFormState, amountInputToCents, useMe, useApiData } from "@/lib/client";
import { Button, ErrorNote, Field, Modal, Select, toast } from "./ui";
import { InfoNote, PaymentFlow, PaymentPreview, SettleFields } from "./settle-fields";
import type { FriendObligation } from "@/lib/balances";
import { obligationKey } from "@/lib/obligation-key";
import { formatUnitAmount } from "@/lib/units";
import type { GroupDetail } from "@/app/groups/[id]/use-group-page-data";
import { directGroupBalanceNote, directPairPreviewLabel, directSettleToast } from "@/lib/settlement-copy";
export { obligationKey };

type SettlementRow = {
  id: number;
  amountCents: number;
  currency: string;
  date: string;
  note: string;
  updatedAt: string;
};

export interface DirectSettleFriend {
  id: number;
  displayName: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
}

export function DirectSettleModal({
  friend,
  onClose,
  onSaved,
  existing,
  preferredSign,
  initialKey,
}: {
  friend: DirectSettleFriend | null;
  onClose: () => void;
  onSaved: () => void;
  existing?: { id: number; amountCents: number; currency: string; date: string; note: string; updatedAt: string } | null;
  preferredSign?: -1 | 1;
  /** Preselects one balance (see obligationKey) when the user picked it from a list. */
  initialKey?: string;
}) {
  if (!friend) return null;
  return (
    <DirectSettleForm
      key={`${friend.id}:${existing?.id ?? "new"}:${initialKey ?? ""}`}
      friend={friend}
      onClose={onClose}
      onSaved={onSaved}
      existing={existing}
      preferredSign={preferredSign}
      initialKey={initialKey}
    />
  );
}

function DirectSettleForm({
  friend,
  onClose,
  onSaved,
  existing,
  preferredSign,
  initialKey,
}: {
  friend: DirectSettleFriend;
  onClose: () => void;
  onSaved: () => void;
  existing?: { id: number; amountCents: number; currency: string; date: string; note: string; updatedAt: string } | null;
  preferredSign?: -1 | 1;
  initialKey?: string;
}) {
  const me = useMe();
  const obligations = friend.obligations.filter((item) => item.netCents !== 0);
  const pickedIndex = initialKey ? obligations.findIndex((item) => obligationKey(item) === initialKey) : -1;
  const moneyObligations = obligations.filter((item) => item.kind !== "unit");
  const matchesSign = (item: FriendObligation) =>
    preferredSign ? Math.sign(item.netCents) === preferredSign : item.netCents < 0;
  const defaultPick = moneyObligations.find(matchesSign)
    ?? obligations.find(matchesSign)
    ?? moneyObligations[0]
    ?? obligations[0];
  const initialIndex = pickedIndex >= 0 ? pickedIndex : Math.max(0, defaultPick ? obligations.indexOf(defaultPick) : -1);
  const initialObligation = obligations[initialIndex];
  const [selectedKey, setSelectedKey] = useState(
    !existing && initialObligation ? obligationKey(initialObligation) : null
  );
  const obligation = obligations.find((item) => obligationKey(item) === selectedKey);
  const { data: groupDetail } = useApiData<GroupDetail>(
    `/api/groups/${obligation?.groupId ?? 0}`,
    0,
    { sync: false, enabled: Boolean(obligation && obligation.groupId !== null && obligation.kind !== "unit") },
  );
  const [direction, setDirection] = useState<"i-paid" | "they-paid">("i-paid");
  const [amount, setAmount] = useState(existing ? (existing.amountCents / 100).toFixed(2) : "");
  const [currency, setCurrency] = useState(existing?.currency ?? initialObligation?.currency ?? "USD");
  const [date, setDate] = useState(existing ? String(existing.date).slice(0, 10) : todayStr());
  const [note, setNote] = useState(existing?.note ?? "");
  const { error, setError, busy, run } = useFormState();
  const shownAmount = obligation ? (Math.abs(obligation.netCents) / 100).toFixed(2) : amount;
  const shownCurrency = obligation?.currency ?? currency;
  const unitName = obligation?.kind === "unit" ? obligation.unitName ?? "unit" : null;
  const formatValue = (cents: number) =>
    obligation?.kind === "unit" ? formatUnitAmount(cents, unitName ?? "unit") : fmtMoney(cents, obligation?.currency ?? currency);
  const openUnitObligations = obligation && obligation.kind !== "unit"
    ? friend.obligations.filter((item) => item.kind === "unit" && item.netCents !== 0)
    : [];
  const groupDetailLoaded = Boolean(obligation && groupDetail?.group.id === obligation.groupId);
  const groupUnitSummaries = groupDetailLoaded && groupDetail
    ? groupDetail.unitBalances.flatMap((unit) => {
        const total = unit.reconcile
          ? unit.nets.reduce((sum, row) => sum + Math.max(row.netCents, 0), 0)
          : unit.obligations.reduce((sum, row) => sum + row.amountCents, 0);
        return total > 0 ? [formatUnitAmount(total, unit.name)] : [];
      })
    : [];
  const friendUnitSummaries = openUnitObligations
    .filter((item) => item.groupId === obligation?.groupId)
    .map((item) => formatUnitAmount(Math.abs(item.netCents), item.unitName ?? "unit"));
  const openUnitsSummary = (groupDetailLoaded ? groupUnitSummaries : friendUnitSummaries).join(" · ") || null;
  const openUnitNote = openUnitObligations.length > 0
    ? `${openUnitObligations.map((item) => {
        const where = item.groupName ? ` in ${item.groupName}` : "";
        return `${formatUnitAmount(Math.abs(item.netCents), item.unitName ?? "unit")}${where}`;
      }).join(" · ")} ${openUnitObligations.length === 1 ? "stays" : "stay"} open`
    : null;

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (selectedKey !== null && !obligation) return setError("This balance changed. Select it again.");
    const amountCents = obligation ? Math.abs(obligation.netCents) : amountInputToCents(amount) ?? 0;
    const paymentCurrency = obligation?.currency ?? currency;
    const paymentDirection = obligation ? (obligation.netCents < 0 ? "i-paid" : "they-paid") : direction;
    if (amountCents <= 0) return setError("Enter a positive amount");
    run(async () => {
      if (existing) {
        const result = await api<{ ok: true; updatedAt: string }>(`/api/settlements/${existing.id}`, {
          method: "PATCH",
          body: { amountCents, currency: paymentCurrency, date, note, expectedUpdatedAt: existing.updatedAt },
        });
        patchReadCache<{ settlements: SettlementRow[] }>(`/api/settlements?friendId=${friend.id}`, (current) => ({
          ...current,
          settlements: current.settlements.map((row) => row.id === existing.id
            ? { ...row, amountCents, currency: paymentCurrency, date, note, updatedAt: result.updatedAt }
            : row),
        }));
      } else if (obligation?.groupId !== null && obligation?.groupId !== undefined) {
        if (!me) throw new Error("Your account is still loading");
        await api(`/api/groups/${obligation.groupId}/settlements`, {
          body: {
            payerId: paymentDirection === "i-paid" ? me.id : friend.id,
            recipientId: paymentDirection === "i-paid" ? friend.id : me.id,
            amountCents,
            currency: paymentCurrency,
            date,
            note,
            settleFullBalance: obligation.kind !== "unit",
            unitId: obligation.kind === "unit" ? obligation.unitId : null,
          },
        });
      } else {
        await api("/api/settlements", {
          body: {
            friendId: friend.id,
            direction: paymentDirection,
            amountCents,
            currency: paymentCurrency,
            date,
            note,
            settleFullBalance: Boolean(obligation),
          },
        });
      }
      onSaved();
      const groupLoaded = Boolean(
        obligation &&
        obligation.kind !== "unit" &&
        groupDetail?.group.id === obligation.groupId &&
        paymentCurrency === groupDetail.group.currency
      );
      const mine = groupLoaded && me
        ? groupDetail?.balances.find((row) => row.userId === me.id)?.netCents
        : undefined;
      const after = groupLoaded && mine !== undefined
        ? mine + (paymentDirection === "i-paid" ? amountCents : -amountCents)
        : undefined;
      const groupAllUsdSettled = groupLoaded && groupDetail && me
        ? groupDetail.balances.every((row) => {
            const payerId = paymentDirection === "i-paid" ? me.id : friend.id;
            const recipientId = paymentDirection === "i-paid" ? friend.id : me.id;
            const projectedNet = row.netCents
              + (row.userId === payerId ? amountCents : 0)
              - (row.userId === recipientId ? amountCents : 0);
            return projectedNet === 0;
          })
        : undefined;
      toast(existing ? "Payment updated" : directSettleToast({
        amountText: formatValue(amountCents),
        direction: paymentDirection,
        friendName: friend.displayName,
        groupName: obligation?.groupName ?? null,
        kind: obligation?.kind ?? "money",
        groupLoaded,
        afterCents: after,
        openUnitsSummary,
        currency: paymentCurrency,
        groupAllUsdSettled,
      }), { key: "settlement" });
      onClose();
    }, existing ? "Could not update settlement" : "Could not record settlement");
  }

  return (
    <Modal open onClose={onClose} title={existing ? `Edit payment with ${friend.displayName}` : `Settle with ${friend.displayName}`}>
      <form onSubmit={submit} className="space-y-3">
        {!existing && obligations.length > 1 && (
          <Field label="Balance">
            <Select value={selectedKey ?? ""} onChange={(e) => setSelectedKey(e.target.value)}>
              {obligations.map((item) => (
                <option key={obligationKey(item)} value={obligationKey(item)}>
                  {item.groupName ?? "Direct balance"} ·{" "}
                  {item.netCents < 0 ? "You owe" : `${friend.displayName} owes you`}{" "}
                  {item.kind === "unit"
                    ? formatUnitAmount(Math.abs(item.netCents), item.unitName ?? "unit")
                    : fmtMoney(Math.abs(item.netCents), item.currency)}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {obligation && (() => {
          const cents = Math.abs(obligation.netCents);
          const iPay = obligation.netCents < 0;
          const format = (value: number) => obligation.kind === "unit"
            ? formatUnitAmount(value, obligation.unitName ?? "unit")
            : fmtMoney(value, obligation.currency);
          const payer = iPay ? "You" : friend.displayName;
          const recipient = iPay ? friend.displayName : "You";
          const paymentText = iPay ? `Record that you paid ${friend.displayName}` : `Record that ${friend.displayName} paid you`;
          const friendLabel = `${friend.displayName}’s balance`;
          const previewLabel = directPairPreviewLabel(
            obligation.groupName,
            friend.displayName,
            obligation.kind === "unit" ? (obligation.unitName ?? "unit") : obligation.currency,
          );
          return (
            <div className="space-y-3">
              {obligations.length <= 1 && (
                <p className="text-meta font-medium text-ink-faint">{obligation.groupName ?? "Direct balance"}</p>
              )}
              <p className="text-row font-semibold text-ink">
                {paymentText} <span className="tnum">{format(cents)}</span>
              </p>
              <PaymentFlow payer={payer} recipient={recipient} cents={cents} format={format} />
              <PaymentPreview
                label={previewLabel}
                format={format}
                rows={[
                  { label: iPay ? "Your balance" : friendLabel, before: -cents, after: 0 },
                  { label: iPay ? friendLabel : "Your balance", before: cents, after: 0 },
                ]}
              />
              {!existing && obligation.kind !== "unit" && me && groupDetail?.group.id === obligation.groupId &&
                obligation.currency === groupDetail.group.currency && (() => {
                  const mine = groupDetail.balances.find((row) => row.userId === me.id)?.netCents;
                  if (mine === undefined) return null;
                  const note = directGroupBalanceNote({
                    mine,
                    iPay,
                    cents,
                    friendName: friend.displayName,
                    groupName: obligation.groupName,
                    currency: obligation.currency,
                  });
                  if (!note) return null;
                  return (
                    <p className="text-body font-medium text-ink-soft">
                      {note}
                    </p>
                  );
                })()}
              {openUnitNote && (
                <p className="text-body font-medium text-ink-soft">{openUnitNote}</p>
              )}
              {!existing && obligation.kind !== "unit" && obligation.groupId !== null && me && (
                <Link
                  href={`/groups/${obligation.groupId}?settle=partial&payer=${iPay ? me.id : friend.id}&recipient=${iPay ? friend.id : me.id}`}
                  className="-ml-1 inline-flex min-h-[var(--control-h-sm)] items-center rounded-lg px-1 text-body font-medium text-accent hover:bg-accent-soft"
                >
                  Change amount or people
                </Link>
              )}
            </div>
          );
        })()}
        {!existing && obligations.length === 0 && (
          <Field label="Direction">
            <Select value={direction} onChange={(e) => setDirection(e.target.value as typeof direction)}>
              <option value="i-paid">I paid {friend.displayName}</option>
              <option value="they-paid">{friend.displayName} paid me</option>
            </Select>
          </Field>
        )}
        <SettleFields
          amount={shownAmount}
          setAmount={setAmount}
          currency={shownCurrency}
          setCurrency={setCurrency}
          date={date}
          setDate={setDate}
          note={note}
          setNote={setNote}
          notePlaceholder="Paid offline"
          lockAmount={Boolean(obligation)}
          lockCurrency={Boolean(obligation)}
          showAmount={!obligation}
        />
        <InfoNote>
          {unitName
            ? `This records ${unitName} paid back outside Splitsies${obligation?.groupName ? ` in ${obligation.groupName}` : ""}. Money balances do not change.`
            : "This records a payment made outside Splitsies. No money moves."}
        </InfoNote>
        <ErrorNote message={error} />
        <div className="flex min-w-0 gap-2">
          <Button type="button" variant="secondary" onClick={onClose} className="shrink-0">Cancel</Button>
          <Button type="submit" busy={busy} data-autofocus className="min-w-0 flex-1 !shrink">
            {!busy && <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />}
            <span className="truncate">
              {existing
                ? "Save changes"
                : shownAmount
                  ? `Record ${formatValue(obligation ? Math.abs(obligation.netCents) : amountInputToCents(amount) ?? 0)}`
                  : "Record payment"}
            </span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}
