export const TARGET_ROW_CLASS = "rounded-lg bg-accent-soft ring-2 ring-accent";

export function positiveRecordId(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export interface RecordTargetRow {
  id: number;
  nudgeId?: number | null;
  recordId?: number | null;
  recordKind?: string | null;
  href?: string | null;
}

export function notificationMatchesNudge(item: RecordTargetRow, nudgeId: number): boolean {
  if (item.nudgeId !== null && item.nudgeId !== undefined && Number(item.nudgeId) === nudgeId) return true;
  if (
    item.recordId !== null &&
    item.recordId !== undefined &&
    Number(item.recordId) === nudgeId &&
    (!item.recordKind || item.recordKind === "nudge")
  ) return true;
  if (item.href) {
    try {
      const url = new URL(item.href, "https://splitwisest.invalid");
      if (url.searchParams.get("nudge") === String(nudgeId)) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export interface NudgeHint {
  fromName?: string | null;
  createdAt?: string | null;
}

export function notificationMatchesNudgeHint(
  item: { category?: string | null; body?: string | null; createdAt?: string | null },
  hint: NudgeHint
): boolean {
  if (item.category !== "reminders") return false;
  const nameMatch = Boolean(hint.fromName && item.body?.includes(`${hint.fromName} sent a settle-up reminder`));
  if (hint.fromName && !nameMatch) return false;
  if (hint.createdAt && item.createdAt) {
    const itemTime = Date.parse(item.createdAt);
    const hintTime = Date.parse(hint.createdAt);
    if (Number.isFinite(itemTime) && Number.isFinite(hintTime) && Math.abs(itemTime - hintTime) <= 5000) return true;
  }
  return nameMatch;
}

export function findNudgeNotificationId(
  items: Array<{ id: number; category?: string | null; body?: string | null; createdAt?: string | null }>,
  hint: NudgeHint
): number | null {
  const matches = items.filter((item) => notificationMatchesNudgeHint(item, hint));
  if (matches.length === 0) return null;
  return matches.reduce((best, item) => (item.id > best ? item.id : best), matches[0].id);
}

export function rowMatchesId(row: { id: number }, targetId: number | null): boolean {
  return targetId !== null && row.id === targetId;
}

export const activityMatchesId = rowMatchesId;
export const friendRequestMatchesId = rowMatchesId;

export interface RecordQuery {
  nudgeId: number | null;
  activityId: number | null;
  friendRequestId: number | null;
}

export function parseRecordQuery(params: URLSearchParams): RecordQuery {
  return {
    nudgeId: positiveRecordId(params.get("nudge")),
    activityId: positiveRecordId(params.get("activity")),
    friendRequestId: positiveRecordId(params.get("friendRequest")),
  };
}
