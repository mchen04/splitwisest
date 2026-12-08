import Link from "next/link";
import { redirect } from "next/navigation";
import { BellOff } from "lucide-react";
import { AppShell } from "@/components/shell";
import { Button, Card, EmptyState } from "@/components/ui";
import { AuthError, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { mapNotification } from "@/lib/notifications";
import { safeNotificationPath } from "@/lib/notification-types";

export default async function OpenNotification({ params }: { params: Promise<{ id: string }> }) {
  const { id: rawId } = await params;
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return <Unavailable />;
  try {
    const token = await requireSessionToken();
    const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
    const [users, rows] = await sql.transaction((tx) => [
      tx`SELECT u.id FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`
        WITH visible AS (
          SELECT * FROM notifications n
          WHERE n.id = ${id} AND n.user_id = ${viewer} AND notification_visible(n)
        ),
        upd AS (
          UPDATE notifications n SET read_at = COALESCE(n.read_at, now())
          FROM visible v WHERE n.id = v.id
          RETURNING n.*
        )
        SELECT upd.*,
          CASE WHEN upd.group_id IS NOT NULL
            AND substring(upd.href from 'expense=([0-9]+)') IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM expenses e
              WHERE e.id = substring(upd.href from 'expense=([0-9]+)')::bigint
                AND e.group_id = upd.group_id
            )
            THEN '/groups/' || upd.group_id || '?tab=activity'
          END AS fallback_href
        FROM upd`,
    ]);
    if (!users[0]) throw new AuthError();
    if (rows[0]) {
      const notification = mapNotification(rows[0]);
      if (rows[0].fallback_href) notification.href = String(rows[0].fallback_href);
      redirect(safeNotificationPath(notification.href));
    }
  } catch (error) {
    if (error instanceof AuthError) {
      redirect(`/login?next=${encodeURIComponent(`/notifications/${rawId}`)}`);
    }
    throw error;
  }
  return <Unavailable />;
}

function Unavailable() {
  return <AppShell title="Open notification"><Card>
    <EmptyState
      icon={<BellOff className="h-6 w-6" />}
      title="Notification unavailable"
      hint="This notification may have been removed, or your connection was interrupted."
      action={<Link href="/notifications"><Button variant="secondary">Back to notifications</Button></Link>}
    />
  </Card></AppShell>;
}
