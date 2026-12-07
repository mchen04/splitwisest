import { Change, feedLine } from "./activity-diff";

export function activityData(data: Record<string, unknown> = {}, actionText?: string): string {
  return JSON.stringify(actionText ? { ...data, actionText } : data);
}

/** Structured field changes, when the row was written by a build that records them.
 *  Rows from before that keep rendering from their stored summary. */
export function activityChanges(data: unknown): Change[] {
  if (!data || typeof data !== "object") return [];
  const raw = (data as Record<string, unknown>).changes;
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is Change => Boolean(c) && typeof c === "object" && "field" in c);
}

export function activityActionText(row: { summary: string; actorName: string; data?: unknown }): string {
  const data = row.data && typeof row.data === "object" ? row.data as Record<string, unknown> : {};
  const line = feedLine(activityChanges(data));
  if (line) return line;
  if (typeof data.actionText === "string") return data.actionText;
  return row.summary.startsWith(row.actorName) ? row.summary.slice(row.actorName.length).trimStart() : row.summary;
}

export function activityPartyId(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

const OFFLINE_ENDING = " (recorded offline)";

function splitPaymentText(actionText: string): {
  payerName: string;
  recipientName: string;
  amount: string;
  ending: string;
} | null {
  const ending = actionText.endsWith(OFFLINE_ENDING) ? OFFLINE_ENDING : "";
  const body = ending ? actionText.slice(0, -OFFLINE_ENDING.length) : actionText;
  const paidAt = body.indexOf(" paid ");
  if (paidAt <= 0) return null;
  const payerName = body.slice(0, paidAt);
  const rest = body.slice(paidAt + " paid ".length);
  const money = /^(.*) (\S*\d[\d,.]*)$/.exec(rest);
  if (money) return { payerName, recipientName: money[1], amount: money[2], ending };
  const unit = /^(.*) (\d+(?:\.\d+)? .+)$/.exec(rest);
  if (unit) return { payerName, recipientName: unit[1], amount: unit[2], ending };
  return null;
}

export function activityAfterActor(row: {
  actorName: string;
  actionText: string;
  type?: string;
  actorId?: number;
  viewerId?: number;
  viewerName?: string;
  payerId?: number | null;
  recipientId?: number | null;
}): string {
  const { actorName, actionText } = row;
  if (row.type !== "settlement.recorded") return ` ${actionText}`;
  const payerId = typeof row.payerId === "number" && Number.isFinite(row.payerId) && row.payerId > 0 ? row.payerId : null;
  const recipientId = typeof row.recipientId === "number" && Number.isFinite(row.recipientId) && row.recipientId > 0 ? row.recipientId : null;
  if (payerId === null || recipientId === null) {
    if (actionText.startsWith("paid ")) return ` ${actionText}`;
    return ` recorded that ${actionText}`;
  }
  const parsed = splitPaymentText(actionText);
  if (!parsed) {
    if (actionText.startsWith("paid ")) return ` ${actionText}`;
    return ` recorded that ${actionText}`;
  }
  const { payerName, recipientName, amount, ending } = parsed;
  const actorIsPayer = row.actorId === payerId;
  const actorIsRecipient = row.actorId === recipientId;
  const viewerIsPayer = row.viewerId === payerId;
  const viewerIsRecipient = row.viewerId === recipientId;
  if (actorIsPayer) {
    return ` paid ${viewerIsRecipient ? "you" : recipientName} ${amount}${ending}`;
  }
  if (actorIsRecipient) {
    if (viewerIsPayer) return ` recorded that you paid ${actorName} ${amount} offline`;
    if (viewerIsRecipient) return ` recorded that ${payerName} paid you ${amount} offline`;
    return ` recorded that ${payerName} paid ${actorName} ${amount} offline`;
  }
  return ` recorded that ${viewerIsPayer ? "you" : payerName} paid ${viewerIsRecipient ? "you" : recipientName} ${amount} offline`;
}
