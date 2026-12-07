"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronRight, ScrollText, UserRound, Users } from "lucide-react";
import { fmtTime, markRead, useApiData, useMe, useSync } from "@/lib/client";
import { AppShell } from "@/components/shell";
import { Card, EmptyState, Button, LoadError, SectionLabel } from "@/components/ui";
import { ActivityIcon, ActivitySummary } from "@/components/activity-summary";
import { TARGET_ROW_CLASS, positiveRecordId, rowMatchesId } from "@/components/ai-chat/record-targets";

// Calendar-day bucket for the feed, so events scan by day instead of as one wall.
function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

function timeOnly(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

interface Activity {
  id: number;
  groupId: number | null;
  groupName: string | null;
  actorId: number;
  actorName: string;
  actionText: string;
  type: string;
  summary: string;
  payerId: number | null;
  recipientId: number | null;
  createdAt: string;
}

export default function ActivityPage() {
  return <Suspense><ActivityFeed /></Suspense>;
}

function ActivityFeed() {
  const me = useMe();
  const [limit, setLimit] = useState(50);
  const params = useSearchParams();
  const targetActivityId = positiveRecordId(params.get("activity"));
  const focusedActivity = useRef<number | null>(null);
  const { data, error, reload } = useApiData<{ activity: Activity[]; hasMore: boolean }>(
    `/api/activity?limit=${limit}`, 0, { sync: false }
  );
  const activity = data?.activity ?? null;
  const hasMore = data?.hasMore ?? false;
  const markedRef = useRef(0);

  useEffect(() => {
    const maxId = activity?.reduce((max, item) => Math.max(max, item.id), 0) ?? 0;
    if (maxId > markedRef.current) {
      markedRef.current = maxId;
      void markRead("activity", maxId);
    }
  }, [activity]);
  useSync((c, prev) => {
    if (c.activityCursor !== prev.activityCursor) reload();
    if (c.activityCursor > markedRef.current) {
      markedRef.current = c.activityCursor;
      void markRead("activity", c.activityCursor);
    }
  }, true);
  useEffect(() => {
    if (targetActivityId === null || !activity || focusedActivity.current === targetActivityId) return;
    const element = document.getElementById(`activity-${targetActivityId}`);
    if (!element) return;
    focusedActivity.current = targetActivityId;
    element.scrollIntoView({ block: "center" });
    element.focus({ preventScroll: true });
  }, [targetActivityId, activity]);

  return (
    <AppShell>
      <h1 className="mb-3 px-1 text-title font-bold tracking-tight text-ink md:shrink-0">Activity</h1>
      <Card className="flex flex-col overflow-hidden md:min-h-0 md:flex-1">
        <div className="md:min-h-0 md:flex-1 md:overflow-y-auto">
          {activity === null && error ? (
            <LoadError what="activity" message={error} onRetry={reload} />
          ) : activity === null ? (
            <div className="space-y-2 p-3">{[...Array(6)].map((_, i) => <div key={i} className="skeleton h-8 w-full" />)}</div>
          ) : activity.length === 0 ? (
            <EmptyState icon={<ScrollText className="h-6 w-6" />} title="Nothing yet" hint="Expenses, payments, and group changes will show up here." />
          ) : (
            <ul>
              {activity.map((a, i) => {
                const showDay = i === 0 || dayLabel(a.createdAt) !== dayLabel(activity[i - 1].createdAt);
                const target = rowMatchesId(a, targetActivityId);
                const otherUserId = a.type === "settlement.recorded" && a.groupId === null
                  ? me && a.payerId === me.id
                    ? a.recipientId
                    : me && a.recipientId === me.id
                      ? a.payerId
                      : null
                  : null;
                return (
                  <li
                    key={a.id}
                    id={`activity-${a.id}`}
                    tabIndex={target ? -1 : undefined}
                    className={`border-b border-line focus-visible:outline-none last:border-0 ${target ? TARGET_ROW_CLASS : ""}`}
                  >
                    {showDay && (
                      <SectionLabel className="border-b border-line bg-subtle/60 px-4 py-1.5">{dayLabel(a.createdAt)}</SectionLabel>
                    )}
                    <div className="flex items-start gap-3 py-3 pl-4 pr-2">
                      <ActivityIcon type={a.type} />
                      <div className="min-w-0 flex-1 pt-0.5">
                        <div className="flex items-start justify-between gap-3">
                          <ActivitySummary activity={a} meId={me?.id} meName={me?.displayName} />
                          <time dateTime={a.createdAt} title={fmtTime(a.createdAt)} className="shrink-0 pt-0.5 text-meta text-ink-faint">
                            {timeOnly(a.createdAt)}
                          </time>
                        </div>
                        <p className="mt-0.5 flex items-center gap-1 text-meta text-ink-faint">
                          {a.groupName ? <Users className="h-3 w-3 shrink-0" aria-hidden /> : <UserRound className="h-3 w-3 shrink-0" aria-hidden />}
                          {a.groupName ? (
                            a.groupId ? (
                              <Link href={`/groups/${a.groupId}?tab=activity`} className="truncate font-medium text-ink-soft hover:text-accent-dark hover:underline">{a.groupName}</Link>
                            ) : <span className="truncate">{a.groupName}</span>
                          ) : <span className="truncate">Direct</span>}
                        </p>
                      </div>
                      {a.groupId ? (
                        <Link
                          href={`/groups/${a.groupId}?tab=activity`}
                          aria-label={`Open ${a.groupName ?? "group"} activity`}
                          tabIndex={-1}
                          className="inline-flex h-[var(--control-h-sm)] w-[var(--control-h-sm)] shrink-0 items-center justify-center self-center rounded-xl text-ink-faint transition-colors hover:bg-subtle hover:text-ink"
                        >
                          <ChevronRight className="h-4 w-4" aria-hidden />
                        </Link>
                      ) : otherUserId !== null ? (
                        <Link
                          href={`/people/${otherUserId}`}
                          aria-label="Open person"
                          tabIndex={-1}
                          className="inline-flex h-[var(--control-h-sm)] w-[var(--control-h-sm)] shrink-0 items-center justify-center self-center rounded-xl text-ink-faint transition-colors hover:bg-subtle hover:text-ink"
                        >
                          <ChevronRight className="h-4 w-4" aria-hidden />
                        </Link>
                      ) : (
                        <span className="w-[var(--control-h-sm)] shrink-0" aria-hidden />
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {activity && activity.length > 0 && hasMore && (
            <div className="border-t border-line p-3 text-center">
              <Button variant="secondary" onClick={() => setLimit((l) => l + 50)}>Load more</Button>
            </div>
          )}
        </div>
      </Card>
    </AppShell>
  );
}
