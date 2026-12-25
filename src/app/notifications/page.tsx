"use client";

import { Suspense, createElement, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Bell, Check, CheckCheck, ChevronRight, CircleDot, HandCoins, MessageSquare, Receipt, Settings, UserPlus, Users, type LucideIcon,
} from "lucide-react";
import { AppShell } from "@/components/shell";
import { Button, Card, EmptyState, ErrorNote, Segmented } from "@/components/ui";
import { api, fmtTime, subscribeCacheReset, takeEphemeralRead, useSync } from "@/lib/client";
import type { NotificationItem } from "@/lib/notification-types";
import {
  TARGET_ROW_CLASS,
  findNudgeNotificationId,
  notificationMatchesNudge,
  positiveRecordId,
  type NudgeHint,
} from "@/components/ai-chat/record-targets";

interface InboxItem extends NotificationItem {
  nudgeId?: number | null;
  recordId?: number | null;
  recordKind?: string | null;
}

interface Inbox { notifications: InboxItem[]; unreadCount: number; nextBefore: number | null }

const ACCENT_BADGE = "bg-accent-soft text-accent";
const CORAL_BADGE = "bg-owe-soft text-owe";
const EMERALD_BADGE = "bg-owed-soft text-owed";
const CATEGORY_BADGES: Record<NotificationItem["category"], { icon: LucideIcon; tone: string }> = {
  expenses: { icon: Receipt, tone: ACCENT_BADGE },
  settlements: { icon: HandCoins, tone: EMERALD_BADGE },
  comments: { icon: MessageSquare, tone: ACCENT_BADGE },
  messages: { icon: MessageSquare, tone: ACCENT_BADGE },
  reminders: { icon: Bell, tone: CORAL_BADGE },
  groups: { icon: Users, tone: ACCENT_BADGE },
  friends: { icon: UserPlus, tone: ACCENT_BADGE },
  test: { icon: Bell, tone: ACCENT_BADGE },
};

function categoryBadge(category: NotificationItem["category"]) {
  return CATEGORY_BADGES[category] ?? CATEGORY_BADGES.test;
}

export function useInbox(path: string) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ path: string; data: Inbox | null; error: string | null }>({ path, data: null, error: null });
  const requestSeq = useRef(0);
  const reloadOnVisible = useRef(false);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const mutate = useCallback((updater: (current: Inbox) => Inbox) => {
    setState((current) => current.data && current.path === path ? { ...current, data: updater(current.data) } : current);
  }, [path]);
  useSync((c, previous) => {
    if (c.notificationCursor !== previous.notificationCursor || c.unread?.notifications !== previous.unread?.notifications) reload();
  });
  useEffect(() => subscribeCacheReset(({ loggedOut }) => {
    requestSeq.current++;
    setState({ path, data: null, error: null });
    if (loggedOut) {
      reloadOnVisible.current = false;
      return;
    }
    if (typeof document !== "undefined" && document.hidden) {
      reloadOnVisible.current = true;
      return;
    }
    reloadOnVisible.current = false;
    reload();
  }), [path, reload]);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const doc = document;
    const win = window;
    const onVisible = () => {
      if (doc.hidden || !reloadOnVisible.current) return;
      reloadOnVisible.current = false;
      reload();
    };
    if (typeof doc.addEventListener === "function") doc.addEventListener("visibilitychange", onVisible);
    if (typeof win.addEventListener === "function") win.addEventListener("focus", onVisible);
    return () => {
      if (typeof doc.removeEventListener === "function") doc.removeEventListener("visibilitychange", onVisible);
      if (typeof win.removeEventListener === "function") win.removeEventListener("focus", onVisible);
    };
  }, [reload]);
  useEffect(() => {
    let active = true;
    const seq = ++requestSeq.current;
    const request = revision === 0
      ? takeEphemeralRead<Inbox>(path) ?? api<Inbox>(path)
      : api<Inbox>(path);
    void request.then((data) => { if (active && seq === requestSeq.current) setState({ path, data, error: null }); })
      .catch(() => {
        if (active && seq === requestSeq.current) {
          setState({ path, data: null, error: "Could not load notifications. Check your connection and try again." });
        }
      });
    return () => { active = false; };
  }, [path, revision]);
  return { data: state.path === path ? state.data : null, error: state.path === path ? state.error : null, reload, mutate };
}

export default function NotificationsPage() { return <Suspense><InboxPage /></Suspense>; }
function InboxPage() {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [before, setBefore] = useState<number | null>(null);
  const path = `/api/notifications?unread=${unreadOnly ? 1 : 0}${before ? `&before=${before}` : ""}`;
  const { data, error, reload, mutate } = useInbox(path);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const params = useSearchParams();
  const nudgeId = positiveRecordId(params.get("nudge"));
  const [nudgeHintState, setNudgeHintState] = useState<{ nudgeId: number; hint: NudgeHint | null } | null>(null);
  const focusedNudge = useRef<number | null>(null);
  useEffect(() => {
    if (nudgeId === null || !data) return;
    if (data.notifications.some((item) => notificationMatchesNudge(item, nudgeId))) return;
    let active = true;
    void api<{ nudges: Array<{ id: number; fromName: string; createdAt: string }> }>("/api/nudges")
      .then((result) => {
        if (!active) return;
        const match = result.nudges.find((nudge) => nudge.id === nudgeId);
        setNudgeHintState({ nudgeId, hint: match ? { fromName: match.fromName, createdAt: match.createdAt } : null });
      })
      .catch(() => {
        if (active) setNudgeHintState({ nudgeId, hint: null });
      });
    return () => {
      active = false;
    };
  }, [nudgeId, data]);
  const nudgeHint = nudgeHintState && nudgeHintState.nudgeId === nudgeId ? nudgeHintState.hint : null;
  const nudgeHintTargetId = data && nudgeHint ? findNudgeNotificationId(data.notifications, nudgeHint) : null;
  useEffect(() => {
    if (nudgeId === null || !data || focusedNudge.current === nudgeId) return;
    const element = document.getElementById(`notification-nudge-${nudgeId}`);
    if (!element) return;
    focusedNudge.current = nudgeId;
    element.scrollIntoView({ block: "center" });
    element.focus({ preventScroll: true });
  }, [nudgeId, data, nudgeHintTargetId]);
  const mark = useCallback(async (body: { id?: number; throughId?: number; read: boolean }) => {
    setBusy(true); setActionError(null);
    try {
      const res = await api<{ ok: true; unreadCount?: number }>("/api/notifications", { method: "PATCH", body });
      const readAt = body.read ? new Date().toISOString() : null;
      mutate((current) => {
        const matches = (item: InboxItem) => body.id !== undefined
          ? item.id === body.id
          : body.throughId !== undefined && item.id <= body.throughId;
        let delta = 0;
        const notifications: InboxItem[] = [];
        for (const item of current.notifications) {
          if (!matches(item)) {
            notifications.push(item);
            continue;
          }
          if (readAt && !item.readAt) delta -= 1;
          else if (!readAt && item.readAt) delta += 1;
          if (readAt && unreadOnly) continue;
          notifications.push({ ...item, readAt });
        }
        const unreadCount = typeof res.unreadCount === "number" ? res.unreadCount : Math.max(0, current.unreadCount + delta);
        return { ...current, notifications, unreadCount };
      });
      if (body.throughId !== undefined && body.read && typeof res.unreadCount === "number" && res.unreadCount > 0) reload();
    } catch { setActionError("Could not save read status. Try again."); }
    finally { setBusy(false); }
  }, [mutate, reload, unreadOnly]);

  return <AppShell title="Notifications">
    <div className="mb-2.5 flex min-h-[var(--control-h)] items-center justify-between gap-2 md:shrink-0">
      <Segmented
        label="Notification filter"
        value={unreadOnly ? "unread" : "all"}
        onChange={(value) => { setUnreadOnly(value === "unread"); setBefore(null); }}
        options={[{ value: "all", label: "All" }, { value: "unread", label: `Unread${data && data.unreadCount > 0 ? ` (${data.unreadCount})` : ""}` }]}
      />
      {data && data.unreadCount > 0 && !before && data.notifications[0] ? (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void mark({ throughId: data.notifications[0].id, read: true })}>
          <CheckCheck className="h-4 w-4" /> Mark all read
        </Button>
      ) : (
        <span className="h-[var(--control-h-sm)] shrink-0" aria-hidden />
      )}
    </div>
    {params.get("test") === "opened" && <p role="status" className="mb-2.5 rounded-xl bg-accent-soft p-2.5 text-body text-accent-dark">Test notification opened.</p>}
    <ErrorNote message={actionError ?? error} />
    {!data && !error && (
      <Card className="overflow-hidden">
        <div role="status" className="divide-y divide-line">
          <span className="sr-only">Loading notifications…</span>
          {[...Array(5)].map((_, i) => (
            <div key={i} className="flex items-center gap-2.5 px-3 py-2.5">
              <div className="skeleton h-8 w-8 shrink-0 rounded-full" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="skeleton h-3.5 w-2/5" />
                <div className="skeleton h-3 w-4/5" />
              </div>
            </div>
          ))}
        </div>
      </Card>
    )}
    {error && <Button className="mt-2" variant="secondary" onClick={reload}>Try again</Button>}
    {data && <>
      {data.notifications.length === 0 ? <Card><EmptyState icon={<Bell className="h-6 w-6" />} title={unreadOnly ? "You’re all caught up" : "No notifications yet"}
        hint={unreadOnly ? "New activity appears here." : "Messages, expenses, and other activity from your friends appear here."} /></Card>
        : <Card className="shrink-0 divide-y divide-line overflow-hidden">
          {data.notifications.map((n) => {
            const target = (nudgeId !== null && notificationMatchesNudge(n, nudgeId)) || n.id === nudgeHintTargetId;
            const { icon, tone } = categoryBadge(n.category);
            return <div
              key={n.id}
              id={target ? `notification-nudge-${nudgeId}` : undefined}
              tabIndex={target ? -1 : undefined}
              className={`flex items-center gap-2.5 px-3 py-2 focus-visible:outline-none sm:px-3.5 ${n.readAt ? "" : "bg-accent-soft/30"} ${target ? TARGET_ROW_CLASS : ""}`}
            >
              <span className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${tone}`} aria-hidden="true">
                {createElement(icon, { className: "h-4 w-4" })}
                {!n.readAt && <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-card bg-accent" />}
              </span>
              <Link href={`/notifications/${n.id}`} className="block min-w-0 flex-1 rounded-lg py-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                <span className="sr-only">{n.readAt ? "Read" : "Unread"}</span>
                <span className="flex min-w-0 items-baseline justify-between gap-2">
                  <span className={`min-w-0 flex-1 truncate text-body ${n.readAt ? "font-medium text-ink-soft" : "font-semibold text-ink"}`}>{n.title}</span>
                  <time dateTime={n.createdAt} className="shrink-0 text-meta text-ink-faint">{fmtTime(n.createdAt)}</time>
                </span>
                <span className="block truncate text-meta text-ink-soft">
                  {n.body}
                </span>
              </Link>
              <button
                type="button"
                disabled={busy}
                aria-label={`Mark ${n.title.toLowerCase()} ${n.readAt ? "unread" : "read"}`}
                title={n.readAt ? "Mark unread" : "Mark read"}
                onClick={() => void mark({ id: n.id, read: !n.readAt })}
                className={`inline-flex h-[var(--control-h-sm)] shrink-0 items-center gap-1 rounded-xl px-2 text-meta font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:pointer-events-none disabled:opacity-40 ${n.readAt ? "text-ink-soft hover:bg-subtle hover:text-ink" : "text-accent-dark hover:bg-accent-soft"}`}
              >
                {n.readAt ? <CircleDot className="h-4 w-4" aria-hidden /> : <Check className="h-4 w-4" aria-hidden />}
                <span className="hidden sm:inline">{n.readAt ? "Unread" : "Read"}</span>
              </button>
            </div>;
          })}
        </Card>}
      {Boolean(before || data.nextBefore) && <div className="mt-2.5 flex items-center gap-2">
        {before && <Button size="sm" variant="secondary" onClick={() => setBefore(null)}>Newest</Button>}
        {data.nextBefore && <Button size="sm" variant="secondary" onClick={() => setBefore(data.nextBefore)}>Older notifications</Button>}
      </div>}
    </>}
    <Link href="/settings#notifications"
      className="mt-2.5 flex min-h-[var(--row-h)] shrink-0 items-center gap-3 rounded-2xl border border-line bg-card px-3.5 py-2.5 shadow-card transition-colors hover:border-line-strong hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-subtle text-ink-soft" aria-hidden="true">
        <Settings className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-body font-semibold text-ink">Notification settings</span>
        <span className="block truncate text-meta text-ink-faint">Expenses, payments, requests</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden="true" />
    </Link>
  </AppShell>;
}
