"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { BellOff } from "lucide-react";
import { AppShell } from "@/components/shell";
import { Button, Card, EmptyState } from "@/components/ui";
import { api } from "@/lib/client";
import { safeNotificationPath, type NotificationItem } from "@/lib/notification-types";

export default function OpenNotification() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const { notification } = await api<{ notification: NotificationItem }>(`/api/notifications/${id}`);
        if (!active) return;
        await api("/api/notifications", { method: "PATCH", body: { id: notification.id, read: true } });
        if (active) router.replace(safeNotificationPath(notification.href));
      } catch { if (active) setError(true); }
    })();
    return () => { active = false; };
  }, [id, router, attempt]);
  return <AppShell title="Open notification"><Card>
    {error ? (
      <EmptyState
        icon={<BellOff className="h-6 w-6" />}
        title="Notification unavailable"
        hint="This notification may have been removed, or your connection was interrupted."
        action={<div className="flex flex-wrap justify-center gap-2">
          <Button onClick={() => { setError(false); setAttempt((value) => value + 1); }}>Try again</Button>
          <Link href="/notifications"><Button variant="secondary">Back to notifications</Button></Link>
        </div>}
      />
    ) : (
      <p role="status" className="px-4 py-8 text-center text-body text-ink-soft">Opening notification…</p>
    )}
  </Card></AppShell>;
}
