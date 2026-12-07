import { fmtMoney } from "./money";

export interface SettlementParties {
  meId: number;
  payerId: number;
  recipientId: number;
  payerName: string;
  recipientName: string;
}

export function signedMoney(cents: number, currency: string): string {
  return cents > 0 ? `+${fmtMoney(cents, currency)}` : fmtMoney(cents, currency);
}

export function recordPaymentWording({
  meId,
  payerId,
  recipientId,
  payerName,
  recipientName,
}: SettlementParties): string {
  if (payerId === meId) return `Record that you paid ${recipientName}`;
  if (recipientId === meId) return `Record that ${payerName} paid you`;
  return `Record that ${payerName} paid ${recipientName}`;
}

export function thirdPartyEligibilityNote(payerName: string, recipientName: string): string {
  return `You can only record payments you made or received — ask ${payerName} or ${recipientName} to record it.`;
}

export function settlementDialogTitle({
  existing,
  meId,
  payerId,
  recipientId,
  payerName,
  recipientName,
}: SettlementParties & { existing?: boolean }): string {
  if (existing) return "Edit recorded payment";
  if (payerId === meId) return `Settle with ${recipientName}`;
  if (recipientId === meId) return `Settle with ${payerName}`;
  return "Record payment";
}

export function recordedPaymentNotice({
  meId,
  payerId,
  recipientId,
  payerName,
  recipientName,
  amountText,
}: SettlementParties & { amountText: string }): string {
  if (payerId === meId) return `Recorded ${amountText} payment to ${recipientName}`;
  if (recipientId === meId) return `Recorded ${amountText} payment from ${payerName}`;
  return `Recorded ${payerName} paid ${recipientName} ${amountText}`;
}

function scopedLabel(groupName: string | undefined, text: string): string {
  return `${groupName ? `${groupName} · ` : ""}${text}`;
}

export function groupBalancePreviewLabel(groupName: string | undefined, currency: string): string {
  return scopedLabel(groupName, `Group balance (${currency})`);
}

export function pairPreviewLabel(
  groupName: string | undefined,
  otherPartyLabel: string,
  currency: string,
): string {
  return scopedLabel(groupName, `Payment with ${otherPartyLabel} (${currency})`);
}

export function unitBalancePreviewLabel(
  groupName: string | undefined,
  otherPartyLabel: string,
  unitName: string,
): string {
  return scopedLabel(groupName, `${otherPartyLabel} (${unitName})`);
}

export function directPairPreviewLabel(
  groupName: string | null,
  friendName: string,
  denomination: string,
): string {
  return `${groupName ?? "Direct"} · with ${friendName} (${denomination})`;
}

export function balancePreviewRows({
  meId,
  payerId,
  recipientId,
  payerName,
  recipientName,
  payerBefore,
  recipientBefore,
  amountCents,
}: {
  meId: number;
  payerId: number;
  recipientId: number;
  payerName: string;
  recipientName: string;
  payerBefore: number;
  recipientBefore: number;
  amountCents: number;
}): { label: string; before: number; after: number }[] {
  const label = (id: number, name: string) => id === meId ? "Your balance" : `${name}’s balance`;
  return [
    { label: label(payerId, payerName), before: payerBefore, after: payerBefore + amountCents },
    { label: label(recipientId, recipientName), before: recipientBefore, after: recipientBefore - amountCents },
  ];
}

export function prefillPairRemainingNote({
  meId,
  payerId,
  recipientId,
  otherPartyName,
  mineBefore,
  paid,
  currency,
  groupName,
}: {
  meId: number;
  payerId: number;
  recipientId: number;
  otherPartyName: string;
  mineBefore: number;
  paid: number;
  currency: string;
  groupName?: string;
}): string | null {
  if (payerId !== meId && recipientId !== meId) return null;
  const after = mineBefore + (payerId === meId ? paid : -paid);
  if (after === 0) return null;
  return `Settles your balance with ${otherPartyName}. ${signedMoney(after, currency)} remains in ${groupName ?? "the group"}.`;
}

export function groupBalanceAfterRow(
  mine: number,
  fromId: number,
  meId: number,
  amountCents: number,
): number {
  return mine + (fromId === meId ? amountCents : -amountCents);
}

export function directGroupBalanceNote({
  mine,
  iPay,
  cents,
  friendName,
  groupName,
  currency,
}: {
  mine: number;
  iPay: boolean;
  cents: number;
  friendName: string;
  groupName: string | null;
  currency: string;
}): string | null {
  const after = mine + (iPay ? cents : -cents);
  if (after === 0) return null;
  const signed = (value: number) =>
    `${value > 0 ? "+" : value < 0 ? "−" : ""}${fmtMoney(Math.abs(value), currency)}`;
  return `Settles your balance with ${friendName}. Your ${groupName ?? "group"} group balance moves from ${signed(mine)} to ${signed(after)}.`;
}

export function groupSettleToast({
  amountText,
  meId,
  payerId,
  recipientId,
  payerName,
  recipientName,
  groupName,
  currency,
  afterCents,
  openUnitsSummary,
  unitName,
  groupLoaded,
  groupAllUsdSettled = true,
}: {
  amountText: string;
  meId: number;
  payerId: number;
  recipientId: number;
  payerName: string;
  recipientName: string;
  groupName?: string;
  currency: string;
  afterCents?: number;
  openUnitsSummary?: string | null;
  unitName?: string | null;
  groupLoaded: boolean;
  groupAllUsdSettled?: boolean;
}): string {
  const notice = recordedPaymentNotice({
    meId,
    payerId,
    recipientId,
    payerName,
    recipientName,
    amountText,
  });
  const place = groupName ?? "Group";
  if (unitName) return `${notice} · ${place} (${unitName}; cash balances unchanged)`;
  if (groupLoaded && afterCents !== undefined) {
    const where = groupName ? ` in ${groupName}` : "";
    if (afterCents < 0) {
      return `${notice} · You still owe ${fmtMoney(Math.abs(afterCents), currency)}${where}`;
    }
    if (afterCents > 0) {
      return `${notice} · You’re still owed ${fmtMoney(afterCents, currency)}${where}`;
    }
    const openUnits = openUnitsSummary?.trim();
    const settledCash = groupAllUsdSettled
      ? `${place} ${currency} balance settled`
      : `Your ${place} ${currency} balance is settled`;
    return `${notice} · ${settledCash}${openUnits ? ` · ${openUnits} still open` : ""}`;
  }
  return `${notice}${groupName ? ` · ${groupName}` : ""}`;
}

export function directSettleToast({
  amountText,
  direction,
  friendName,
  groupName,
  kind,
  groupLoaded,
  afterCents,
  openUnitsSummary,
  currency,
  groupAllUsdSettled = true,
}: {
  amountText: string;
  direction: "i-paid" | "they-paid";
  friendName: string;
  groupName?: string | null;
  kind: "money" | "unit";
  groupLoaded: boolean;
  afterCents?: number;
  openUnitsSummary?: string | null;
  currency: string;
  groupAllUsdSettled?: boolean;
}): string {
  const directionText = direction === "i-paid" ? `to ${friendName}` : `from ${friendName}`;
  if (kind === "unit") {
    return `Recorded ${amountText} ${directionText}${groupName ? ` · ${groupName}` : ""} · cash balances unchanged`;
  }
  const base = `Recorded ${amountText} payment ${directionText}`;
  if (groupName) {
    if (groupLoaded && afterCents !== undefined) {
      const where = ` in ${groupName}`;
      if (afterCents < 0) {
        return `${base} · You still owe ${fmtMoney(Math.abs(afterCents), currency)}${where}`;
      }
      if (afterCents > 0) {
        return `${base} · You’re still owed ${fmtMoney(afterCents, currency)}${where}`;
      }
      const openUnits = openUnitsSummary?.trim();
      const settledCash = groupAllUsdSettled
        ? `${groupName} ${currency} balance settled`
        : `Your ${groupName} ${currency} balance is settled`;
      return `${base} · ${settledCash}${openUnits ? ` · ${openUnits} still open` : ""}`;
    }
    return `${base} · with ${friendName} settled in ${groupName}`;
  }
  return `${base} · direct balance updated`;
}
