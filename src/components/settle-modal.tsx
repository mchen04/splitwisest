"use client";

import { useEffect, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { api, todayStr, fmtMoney, useFormState, amountInputToCents, useApiData } from "@/lib/client";
import { Button, Field, Select, Modal, ErrorNote, toast } from "./ui";
import { InfoNote, PaymentFlow, PaymentPreview, SettleFields } from "./settle-fields";
import { Member } from "./expense-form";
import { formatUnitAmount } from "@/lib/units";
import type { GroupDetail } from "@/app/groups/[id]/use-group-page-data";
import {
  balancePreviewRows,
  groupBalancePreviewLabel,
  groupSettleToast,
  pairPreviewLabel,
  prefillPairRemainingNote,
  recordPaymentWording,
  settlementDialogTitle,
  thirdPartyEligibilityNote,
} from "@/lib/settlement-copy";

// Records an offline payment — purely a ledger entry, no money moves here.
export function SettleModal({
  open,
  onClose,
  onSaved,
  groupId,
  groupName,
  members,
  people: peopleProp,
  meId,
  defaultCurrency,
  prefill,
  start,
  existing,
  onCustom,
  unit,
  openUnitsNote,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  groupId: number;
  groupName?: string;
  members: Member[];
  people?: { id: number; displayName: string }[];
  meId: number;
  defaultCurrency: string;
  prefill?: { payerId: number; recipientId: number; amountCents: number } | null;
  /** Who pays whom, with the amount left editable (a partial payment opened from another page). */
  start?: { payerId: number; recipientId: number } | null;
  existing?: { id: number; payerId: number; recipientId: number; amountCents: number; currency: string;
    unitId?: number | null; unitName?: string | null; date: string; note: string; updatedAt: string } | null;
  /** Unlocks a suggested payment so the user can change who or how much. */
  onCustom?: () => void;
  unit?: { id: number; name: string } | null;
  openUnitsNote?: string | null;
}) {
  const [payerId, setPayerId] = useState(meId);
  const [recipientId, setRecipientId] = useState(0);
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency);
  const [date, setDate] = useState(todayStr());
  const [note, setNote] = useState("");
  const { error, setError, busy, run } = useFormState();
  const people = peopleProp ?? members;
  const nameOf = (id: number) => people.find((m) => m.id === id)?.displayName ?? "Someone";
  const isParty = Boolean(existing) || payerId === meId || recipientId === meId;
  const titlePayerId = prefill?.payerId ?? payerId;
  const titleRecipientId = prefill?.recipientId
    ?? (recipientId !== 0 ? recipientId : people.find((m) => m.id !== meId)?.id ?? 0);
  const settleTitle = settlementDialogTitle({
    existing: Boolean(existing),
    meId,
    payerId: titlePayerId,
    recipientId: titleRecipientId,
    payerName: nameOf(titlePayerId),
    recipientName: nameOf(titleRecipientId),
  });
  const activeUnit = unit ?? (existing?.unitId && existing.unitName
    ? { id: existing.unitId, name: existing.unitName }
    : null);
  const { data: groupDetail } = useApiData<GroupDetail>(
    `/api/groups/${groupId}`, 0, { sync: false, enabled: open && !activeUnit });
  const detailOpenUnits = open && !activeUnit && groupDetail?.group.id === groupId
    ? groupDetail.unitBalances.flatMap((unitBalance) => {
        const where = groupName ? ` in ${groupName}` : "";
        if (unitBalance.reconcile) {
          const net = unitBalance.nets.find((row) => row.userId === meId)?.netCents ?? 0;
          return net !== 0 ? [`${formatUnitAmount(Math.abs(net), unitBalance.name)}${where}`] : [];
        }
        const gross = unitBalance.gross.find((row) => row.userId === meId);
        return [gross?.owesCents ?? 0, gross?.owedCents ?? 0]
          .flatMap((amount) => amount > 0 ? [`${formatUnitAmount(amount, unitBalance.name)}${where}`] : []);
      })
    : [];
  const openUnitsSummary = open && !activeUnit && groupDetail?.group.id === groupId
    ? groupDetail.unitBalances.flatMap((unitBalance) => {
        const total = unitBalance.reconcile
          ? unitBalance.nets.reduce((sum, row) => sum + Math.max(row.netCents, 0), 0)
          : unitBalance.obligations.reduce((sum, row) => sum + row.amountCents, 0);
        return total > 0 ? [formatUnitAmount(total, unitBalance.name)] : [];
      }).join(" · ") || null
    : null;
  const moneyOpenUnitsNote = openUnitsNote
    || (detailOpenUnits.length > 0
      ? `${detailOpenUnits.join(" · ")} ${detailOpenUnits.length === 1 ? "stays" : "stay"} open`
      : null);
  const amountText = (cents: number) => activeUnit
    ? formatUnitAmount(cents, activeUnit.name)
    : fmtMoney(cents, currency);
  const submitLabel = existing
    ? "Save changes"
    : activeUnit
      ? amount
        ? `Record ${formatUnitAmount(amountInputToCents(amount) ?? 0, activeUnit.name)}`
        : `Record ${activeUnit.name}`
      : amount
        ? `Record ${amountText(amountInputToCents(amount) ?? 0)}`
        : "Record payment";

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (existing) {
      // Reset the settlement form when opening or switching the edited payment.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPayerId(existing.payerId);
      setRecipientId(existing.recipientId);
      setAmount((existing.amountCents / 100).toFixed(2));
      setCurrency(existing.currency);
      setDate(String(existing.date).slice(0, 10));
      setNote(existing.note);
    } else {
      setDate(todayStr());
      setNote("");
      setCurrency(defaultCurrency);
      const startOk = start && people.some((m) => m.id === start.payerId) && people.some((m) => m.id === start.recipientId);
      if (prefill) {
        setPayerId(prefill.payerId);
        setRecipientId(prefill.recipientId);
        setAmount((prefill.amountCents / 100).toFixed(2));
      } else if (start && startOk) {
        setPayerId(start.payerId);
        setRecipientId(start.recipientId);
        setAmount("");
      } else {
        setPayerId(meId);
        setRecipientId(people.find((m) => m.id !== meId)?.id ?? 0);
        setAmount("");
      }
    }
    // Only reset when the modal opens — background sync refreshes replace the
    // members array reference and must not wipe in-progress input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, existing?.id]);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const amountCents = amountInputToCents(amount) ?? 0;
    if (amountCents <= 0) return setError("Enter a positive amount");
    if (payerId === recipientId) return setError("Payer and recipient must be different");
    if (!isParty) return setError(thirdPartyEligibilityNote(nameOf(payerId), nameOf(recipientId)));
    run(async () => {
      if (existing) {
        await api(`/api/settlements/${existing.id}`, {
          method: "PATCH",
          body: { amountCents, currency, unitId: activeUnit?.id ?? null, date, note, expectedUpdatedAt: existing.updatedAt },
        });
      } else {
        await api(`/api/groups/${groupId}/settlements`, {
          body: { payerId, recipientId, amountCents, currency, unitId: activeUnit?.id ?? null, date, note, settleFullBalance: Boolean(prefill) },
        });
      }
      onSaved();
      if (existing) {
        toast("Payment updated", { key: "settlement" });
        onClose();
        return;
      }
      const loadedDetail = !activeUnit && groupDetail?.group.id === groupId && currency === groupDetail.group.currency
        ? groupDetail
        : null;
      const viewerBefore = loadedDetail?.balances.find((row) => row.userId === meId)?.netCents;
      const afterCents = viewerBefore === undefined
        ? undefined
        : viewerBefore + (payerId === meId ? amountCents : -amountCents);
      const groupAllUsdSettled = loadedDetail
        ? loadedDetail.balances.every((row) => {
            const projectedNet = row.netCents
              + (row.userId === payerId ? amountCents : 0)
              - (row.userId === recipientId ? amountCents : 0);
            return projectedNet === 0;
          })
        : undefined;
      toast(groupSettleToast({
        amountText: amountText(amountCents),
        meId,
        payerId,
        recipientId,
        payerName: nameOf(payerId),
        recipientName: nameOf(recipientId),
        groupName,
        currency,
        afterCents,
        openUnitsSummary,
        unitName: activeUnit?.name,
        groupLoaded: Boolean(loadedDetail),
        groupAllUsdSettled,
      }), { key: "settlement" });
      onClose();
    }, existing ? "Could not update settlement" : "Could not record settlement");
  }

  return (
    <Modal open={open} onClose={onClose} title={settleTitle}>
      <form onSubmit={submit} className="space-y-3">
        {prefill && !existing ? (() => {
          const format = (cents: number) => activeUnit ? formatUnitAmount(cents, activeUnit.name) : fmtMoney(cents, defaultCurrency);
          const payer = prefill.payerId === meId ? "You" : nameOf(prefill.payerId);
          const recipient = prefill.recipientId === meId ? "You" : nameOf(prefill.recipientId);
          const otherPartyLabel = prefill.payerId === meId
            ? nameOf(prefill.recipientId)
            : prefill.recipientId === meId
              ? nameOf(prefill.payerId)
              : `${nameOf(prefill.payerId)} and ${nameOf(prefill.recipientId)}`;
          const entered = amountInputToCents(amount);
          const paid = payerId === prefill.payerId && recipientId === prefill.recipientId && entered && entered > 0
            ? entered
            : prefill.amountCents;
          const groupMatches = !activeUnit && groupDetail?.group.id === groupId && currency === groupDetail.group.currency;
          const payerBalance = groupMatches ? groupDetail?.balances.find((row) => row.userId === prefill.payerId) : undefined;
          const recipientBalance = groupMatches ? groupDetail?.balances.find((row) => row.userId === prefill.recipientId) : undefined;
          const groupRows = payerBalance && recipientBalance
            ? balancePreviewRows({
                meId,
                payerId: prefill.payerId,
                recipientId: prefill.recipientId,
                payerName: payer,
                recipientName: recipient,
                payerBefore: payerBalance.netCents,
                recipientBefore: recipientBalance.netCents,
                amountCents: paid,
              })
            : null;
          const pairRows = balancePreviewRows({
            meId,
            payerId: prefill.payerId,
            recipientId: prefill.recipientId,
            payerName: payer,
            recipientName: recipient,
            payerBefore: -prefill.amountCents,
            recipientBefore: prefill.amountCents,
            amountCents: paid,
          });
          const previewLabel = groupRows || activeUnit
            ? groupBalancePreviewLabel(groupName, activeUnit ? activeUnit.name : currency)
            : pairPreviewLabel(groupName, otherPartyLabel, currency);
          const viewerBalance = groupMatches ? groupDetail?.balances.find((row) => row.userId === meId) : undefined;
          const remainingNote = groupRows && viewerBalance && !activeUnit
            ? prefillPairRemainingNote({
                meId,
                payerId: prefill.payerId,
                recipientId: prefill.recipientId,
                otherPartyName: otherPartyLabel,
                mineBefore: viewerBalance.netCents,
                paid,
                currency,
                groupName,
              })
            : null;
          return (
            <div className="space-y-3">
              <p className="text-row font-semibold text-ink">
                {recordPaymentWording({
                  meId,
                  payerId: prefill.payerId,
                  recipientId: prefill.recipientId,
                  payerName: nameOf(prefill.payerId),
                  recipientName: nameOf(prefill.recipientId),
                })} <span className="tnum">{format(prefill.amountCents)}</span>
              </p>
              <PaymentFlow payer={payer} recipient={recipient} cents={prefill.amountCents} format={format} />
              {isParty || payerId === recipientId ? (
                <PaymentPreview
                  label={previewLabel}
                  format={format}
                  rows={groupRows ?? pairRows}
                />
              ) : null}
              {remainingNote && (
                <p className="text-body font-medium text-ink-soft">{remainingNote}</p>
              )}
              {moneyOpenUnitsNote && (
                <p className="text-body font-medium text-ink-soft">{moneyOpenUnitsNote}</p>
              )}
              {onCustom && (
                <button type="button" onClick={onCustom} className="-ml-1 inline-flex min-h-[var(--control-h-sm)] items-center rounded-lg px-1 text-body font-medium text-accent hover:bg-accent-soft">
                  Change amount or people
                </button>
              )}
            </div>
          );
        })() : (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Who paid">
            <Select value={payerId} disabled={!!existing || !!prefill} onChange={(e) => setPayerId(Number(e.target.value))}>
              {people.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Who received">
            <Select value={recipientId} disabled={!!existing || !!prefill} onChange={(e) => setRecipientId(Number(e.target.value))}>
              {people.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        )}
        {!existing && !prefill && !activeUnit && isParty && groupDetail?.group.id === groupId && currency === groupDetail.group.currency && (() => {
          const cents = amountInputToCents(amount) ?? 0;
          if (cents <= 0 || payerId === recipientId) return null;
          const payerBalance = groupDetail.balances.find((row) => row.userId === payerId);
          const recipientBalance = groupDetail.balances.find((row) => row.userId === recipientId);
          if (!payerBalance || !recipientBalance) return null;
          const wording = recordPaymentWording({
            meId,
            payerId,
            recipientId,
            payerName: nameOf(payerId),
            recipientName: nameOf(recipientId),
          });
          return (
            <div className="space-y-2">
              <p className="text-body font-medium text-ink">
                {wording} <span className="tnum">{fmtMoney(cents, currency)}</span>
              </p>
              <PaymentPreview
                label={groupBalancePreviewLabel(groupName, currency)}
                format={(value) => fmtMoney(value, currency)}
                rows={balancePreviewRows({
                  meId,
                  payerId,
                  recipientId,
                  payerName: nameOf(payerId),
                  recipientName: nameOf(recipientId),
                  payerBefore: payerBalance.netCents,
                  recipientBefore: recipientBalance.netCents,
                  amountCents: cents,
                })}
              />
            </div>
          );
        })()}
        {!isParty && payerId !== recipientId && (
          <p role="status" className="rounded-xl border border-line bg-subtle/60 px-3 py-2 text-body text-ink-soft">
            {thirdPartyEligibilityNote(nameOf(payerId), nameOf(recipientId))}
          </p>
        )}
        <SettleFields
          amount={amount} setAmount={setAmount}
          currency={currency} setCurrency={setCurrency}
          date={date} setDate={setDate}
          note={note} setNote={setNote}
          notePlaceholder="Paid offline"
          lockAmount={Boolean(prefill && !existing)}
          lockCurrency={Boolean(prefill && !existing)}
          showAmount={!(prefill && !existing)}
          unitName={activeUnit?.name ?? null}
        />
        <InfoNote>
          {activeUnit
            ? `This records ${activeUnit.name} paid back outside Splitsies${groupName ? ` in ${groupName}` : ""}. Money balances do not change.`
            : "This records a payment made outside Splitsies. No money moves."}
        </InfoNote>
        <ErrorNote message={error} />
        <div className="flex min-w-0 gap-2">
          <Button type="button" variant="secondary" onClick={onClose} className="shrink-0">
            Cancel
          </Button>
          <Button type="submit" busy={busy} disabled={busy || !isParty || payerId === recipientId} data-autofocus className="min-w-0 flex-1 !shrink">
            {!busy && <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />}
            <span className="truncate">{submitLabel}</span>
          </Button>
        </div>
      </form>
    </Modal>
  );
}
