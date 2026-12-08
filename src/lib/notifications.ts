import { cookies } from "next/headers";
import { sql } from "./db";
import { ApiError } from "./api";
import { NOTIFICATION_CATEGORIES, type NotificationCategory, type NotificationItem } from "./notification-types";
import { pushAllowedFor, pushKeys } from "./web-push";

function numericId(value: unknown): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : null;
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function textField(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

const OFFLINE_ENDING = " (recorded offline)";

function settlementParts(actionText: string): { amount: string; offline: boolean } | null {
  const offline = actionText.endsWith(OFFLINE_ENDING);
  const body = offline ? actionText.slice(0, -OFFLINE_ENDING.length) : actionText;
  const paidAt = body.indexOf(" paid ");
  if (paidAt <= 0) return null;
  const rest = body.slice(paidAt + " paid ".length);
  const money = /^(.*) (\S*\d[\d,.]*)$/.exec(rest);
  if (money) return { amount: money[2], offline };
  const unit = /^(.*) (\d+(?:\.\d+)? .+)$/.exec(rest);
  if (unit) return { amount: unit[2], offline };
  return null;
}

function formatSettlementAction(row: {
  payerName: string; recipientName: string; payerId: number; recipientId: number; viewerId: number; actionText: string;
}): string {
  const parts = settlementParts(row.actionText);
  if (!parts) return ` recorded that ${row.actionText}`;
  const payer = row.viewerId === row.payerId ? "you" : row.payerName;
  const recipient = row.viewerId === row.recipientId ? "you" : row.recipientName;
  return ` recorded that ${payer} paid ${recipient} ${parts.amount}${parts.offline ? " offline" : ""}`;
}

export function mapNotification(row: Record<string, unknown>, viewerId?: number): NotificationItem {
  let body = String(row.body);
  const viewer = numericId(viewerId);
  const actorId = numericId(row.actor_id ?? row.actorId);
  const actorName = textField(row.actor_name ?? row.actorName);
  const payerId = numericId(row.payer_id ?? row.payerId);
  const payerName = textField(row.payer_name ?? row.payerName);
  const recipientId = numericId(row.recipient_id ?? row.recipientId);
  const recipientName = textField(row.recipient_name ?? row.recipientName);
  const actionText = textField(row.activity_summary ?? row.activitySummary);
  if (row.type === "settlement.recorded" && viewer && actorId && actorName && payerId && payerName && recipientId && recipientName && actionText) {
    const groupName = textField(row.activity_group_name ?? row.activityGroupName);
    body = `${actorId === viewer ? "You" : actorName}${formatSettlementAction({ payerName, recipientName, payerId, recipientId,
      viewerId: viewer, actionText })}${groupName ? ` · ${groupName}` : ""}`;
  }
  if (row.type === "nudge.received") {
    const groupName = textField(row.notification_group_name ?? row.notificationGroupName);
    if (groupName && !body.endsWith(` · ${groupName}`)) body = `${body} · ${groupName}`;
  }
  return { id: Number(row.id), category: row.category as NotificationItem["category"],
    title: String(row.title), body, href: String(row.href),
    createdAt: String(row.created_at), readAt: row.read_at ? String(row.read_at) : null };
}

export function notificationSettingsPayload(
  userId: number,
  prefs: { push_enabled?: unknown; categories?: Record<string, boolean> | null }[],
  devices: Record<string, unknown>[],
) {
  const categories = Object.fromEntries(Object.keys(NOTIFICATION_CATEGORIES).map((key) =>
    [key, prefs[0]?.categories?.[key] !== false])) as Record<NotificationCategory, boolean>;
  return {
    preferences: { pushEnabled: prefs[0]?.push_enabled !== false, categories },
    devices: devices.map((d) => ({ id: Number(d.id), label: String(d.label), updatedAt: String(d.updated_at) })),
    publicKey: pushAllowedFor(userId) ? pushKeys()?.publicKey ?? null : null,
  };
}

export async function notificationSettings(userId: number) {
  const [prefs, devices] = await sql.transaction((tx) => [
    tx`SELECT push_enabled, categories FROM notification_preferences WHERE user_id = ${userId}`,
    tx`SELECT s.id, s.label, s.updated_at FROM push_subscriptions s
      JOIN sessions sess ON sess.token = s.session_token AND sess.expires_at > now()
      WHERE s.user_id = ${userId} ORDER BY s.updated_at DESC`,
  ]);
  return notificationSettingsPayload(userId, prefs, devices);
}

export async function notificationSessionToken(): Promise<string> {
  const token = (await cookies()).get("sw_session")?.value;
  if (!token) throw new ApiError("Please log in again", 401);
  return token;
}

export async function assertNotificationRateLimit(userId: number, action: string, limit: number) {
  const rows = await sql`INSERT INTO auth_rate_limits(scope, key, window_start, attempts)
    VALUES (${`notification:${action}`}, ${String(userId)}, now(), 1)
    ON CONFLICT(scope, key) DO UPDATE SET
      window_start = CASE WHEN auth_rate_limits.window_start < now() - interval '1 minute' THEN now() ELSE auth_rate_limits.window_start END,
      attempts = CASE WHEN auth_rate_limits.window_start < now() - interval '1 minute' THEN 1 ELSE auth_rate_limits.attempts + 1 END
    RETURNING attempts`;
  if (Number(rows[0].attempts) > limit) throw new ApiError("Please wait a minute before trying again", 429);
}
