import { readSession } from "@/app/api/_lib/read-session";
import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, ApiError } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { createTestNotificationForToken } from "@/lib/notifications";
import { pushAllowedFor, pushKeys } from "@/lib/web-push";
import { deliverNotifications } from "@/lib/notification-delivery";

export const maxDuration = 60;
export const GET = handler(async (req: NextRequest) => {
  const { rows: [rows] } = await readSession((userId) => {
    const id = z.coerce.number().int().positive().parse(req.nextUrl.searchParams.get("id"));
    return [sql`SELECT d.state, d.attempts FROM notifications n
    LEFT JOIN notification_deliveries d ON d.notification_id = n.id
    WHERE n.id = ${id} AND n.user_id = ${userId} AND n.category = 'test'`];
  });
  if (!rows.length) throw new ApiError("Test not found", 404);
  return NextResponse.json({ state: rows[0].state ?? "failed", attempts: Number(rows[0].attempts ?? 0) },
    { headers: { "Cache-Control": "private, no-store" } });
});
export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = z.object({ subscriptionId: z.number().int().positive(),
    delaySeconds: z.union([z.literal(0), z.literal(15)]).default(0) }).safeParse(await req.json().catch(() => null));
  const result = await createTestNotificationForToken({
    token,
    subscriptionId: parsed.success ? parsed.data.subscriptionId : null,
    delaySeconds: parsed.success ? parsed.data.delaySeconds : 0,
    bodyValid: parsed.success,
  });
  if (!pushKeys() || !pushAllowedFor(result.userId)) throw new ApiError("Phone notifications are not available", 503);
  if (result.attempts !== null && result.attempts > 3) {
    throw new ApiError("Please wait a minute before trying again", 429);
  }
  if (!parsed.success) throw parsed.error;
  if (result.notificationId === null) throw new ApiError("Reconnect this device before sending a test", 409);
  const delaySeconds = parsed.data.delaySeconds;
  after(async () => {
    if (delaySeconds) await new Promise((resolve) => setTimeout(resolve, delaySeconds * 1000));
    try { await deliverNotifications(); } catch { console.error("Test notification remains queued"); }
  });
  return NextResponse.json({ id: result.notificationId, queued: true, delaySeconds });
});
