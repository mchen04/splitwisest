"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export class ApiClientError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function api<T = unknown>(
  path: string,
  opts: { method?: string; body?: unknown; form?: FormData; sync?: boolean } = {}
): Promise<T> {
  const method = opts.method ?? (opts.body || opts.form ? "POST" : "GET");
  if (method !== "GET") clearEphemeralReads();
  const res = await fetch(path, {
    method,
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    body: opts.form ?? (opts.body ? JSON.stringify(opts.body) : undefined),
  });
  if (res.status === 401 && typeof window !== "undefined" && !location.pathname.startsWith("/login")) {
    clearReadCache(true);
    const next = /^\/notifications(?:\/\d+)?$/.test(location.pathname) ? `?next=${encodeURIComponent(location.pathname)}` : "";
    location.href = `/login${next}`;
    throw new ApiClientError("Not authenticated", 401);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiClientError(json.error ?? "Request failed", res.status);
  if (method !== "GET") applyWriteResult(path, json);
  const confirmedWrite = (json as { expense?: unknown; message?: unknown } | null);
  const suppressesSync = opts.sync === false
    || (!!confirmedWrite?.expense && /^\/api\/groups\/\d+\/expenses$/.test(path))
    || (!!confirmedWrite?.message && /^\/api\/(groups\/\d+|dm\/\d+)\/messages$/.test(path));
  // The read cache is only a stale-while-revalidate paint layer — apiCached
  // always fetches fresh — so mutations don't need to clear it (doing so made
  // remounting shells flash empty). Auth changes do clear it, so one account's
  // data never paints for another.
  if (method !== "GET" && !suppressesSync) {
    // Keep stale values available for paint, but force the next read to reach
    // the server. Authentication changes must remove the previous owner data.
    for (const key of cacheTimes.keys()) cacheTimes.set(key, 0);
    if (path.startsWith("/api/auth")) {
      clearReadCache(path.endsWith("/logout"));
      lastSync = null;
      syncAccountVersion++;
      syncLoggedOut = path.endsWith("/logout");
      if (syncLoggedOut) {
        const { forgetPushDevice } = await import("./push-client");
        forgetPushDevice();
      }
    }
    if (!syncLoggedOut) requestSync(true);
  }
  return json as T;
}

// --- Read-side cache -------------------------------------------------------
// GET responses are cached at module level (stale-while-revalidate): a
// remounting hook renders the last known payload instantly while a fresh fetch
// runs in the background. Identical concurrent GETs share one request.
const dataCache = new Map<string, unknown>();
const cacheTimes = new Map<string, number>();
const cacheStoredAt = new Map<string, number>();
const inflight = new Map<string, Promise<unknown>>();
const requestGeneration = new Map<string, number>();
const readUpdateListeners = new Set<(path: string) => void>();
const ephemeralReads = new Map<string, { owner: string | null; at: number; promise: Promise<unknown> }>();
let cacheEpoch = 0;
const READ_CACHE_KEY = "splitwisest.read-cache.v1";
const CACHE_OWNER_COOKIE = "sw_cache_owner";
const BUILD_ID = process.env.NEXT_PUBLIC_BUILD_ID ?? "";
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FRESH_DEDUPE_MS = 1500;
const EPHEMERAL_READ_TTL_MS = 5000;
const MAX_CACHE_ENTRIES = 80;
const MAX_CACHE_BYTES = 3_500_000;
let cacheHydrated = false;
let persistScheduled = false;

interface StoredReadCache {
  owner: string;
  build: string;
  entries: [string, unknown, number][];
}

function cacheOwner(): string | null {
  if (typeof document === "undefined") return null;
  const part = document.cookie.split("; ").find((item) => item.startsWith(`${CACHE_OWNER_COOKIE}=`));
  return part ? decodeURIComponent(part.slice(CACHE_OWNER_COOKIE.length + 1)) : null;
}

function clearReadCache(clearOwnerCookie = false) {
  cacheEpoch++;
  dataCache.clear();
  cacheTimes.clear();
  cacheStoredAt.clear();
  requestGeneration.clear();
  clearEphemeralReads();
  lastSyncAt = null;
  cacheHydrated = true;
  if (typeof window !== "undefined") {
    try { localStorage.removeItem(READ_CACHE_KEY); } catch {}
    if (clearOwnerCookie) {
      document.cookie = `${CACHE_OWNER_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`;
    }
  }
}

export function hydrateReadCache() {
  if (cacheHydrated || typeof window === "undefined") return;
  cacheHydrated = true;
  const owner = cacheOwner();
  if (!owner) return;
  try {
    const raw = localStorage.getItem(READ_CACHE_KEY);
    if (!raw) return;
    const stored = JSON.parse(raw) as StoredReadCache;
    if (!BUILD_ID || stored.build !== BUILD_ID || stored.owner !== owner || !Array.isArray(stored.entries)) {
      localStorage.removeItem(READ_CACHE_KEY);
      return;
    }
    const cutoff = Date.now() - MAX_CACHE_AGE_MS;
    for (const entry of stored.entries) {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[2] !== "number") continue;
      if (entry[2] < cutoff) continue;
      if (entry[0].startsWith("/api/notifications")) continue;
      dataCache.set(entry[0], entry[1]);
      // Persisted values paint immediately but always revalidate after reload.
      cacheTimes.set(entry[0], 0);
      cacheStoredAt.set(entry[0], entry[2]);
    }
  } catch {
    try { localStorage.removeItem(READ_CACHE_KEY); } catch {}
  }
}

function persistReadCache() {
  persistScheduled = false;
  if (typeof window === "undefined") return;
  const owner = cacheOwner();
  if (!owner) return;
  const entries = [...dataCache.entries()]
    .filter(([path]) => !path.startsWith("/api/notifications"))
    .map(([path, value]) => [path, value, cacheStoredAt.get(path) ?? Date.now()] as [string, unknown, number])
    .sort((a, b) => b[2] - a[2])
    .slice(0, MAX_CACHE_ENTRIES);
  try {
    let payload = JSON.stringify({ owner, build: BUILD_ID, entries } satisfies StoredReadCache);
    while (payload.length > MAX_CACHE_BYTES && entries.length > 1) {
      entries.pop();
      payload = JSON.stringify({ owner, build: BUILD_ID, entries } satisfies StoredReadCache);
    }
    localStorage.setItem(READ_CACHE_KEY, payload);
  } catch {
    // Storage can be disabled or full. Memory caching still works.
  }
}

function scheduleCachePersist() {
  if (persistScheduled || typeof window === "undefined") return;
  persistScheduled = true;
  if ("requestIdleCallback" in window) {
    window.requestIdleCallback(persistReadCache, { timeout: 1000 });
  } else {
    globalThis.setTimeout(persistReadCache, 0);
  }
}

// Synchronous read of the last cached payload for a path (or null). Pages that
// manage their own fetch state use this to seed useState so a revisit renders
// the previous data instantly instead of flashing a skeleton.
export function cacheGet<T>(path: string): T | null {
  hydrateReadCache();
  return (dataCache.get(path) as T | undefined) ?? null;
}

function clearEphemeralReads() {
  ephemeralReads.clear();
}

export function warmEphemeralRead<T = unknown>(path: string): Promise<T> {
  const owner = cacheOwner();
  for (const [key, entry] of ephemeralReads) {
    if (entry.owner !== owner || Date.now() - entry.at >= EPHEMERAL_READ_TTL_MS) ephemeralReads.delete(key);
  }
  const entry = { owner, at: Date.now(), promise: api<T>(path) };
  ephemeralReads.set(path, entry);
  entry.promise.catch(() => {
    if (ephemeralReads.get(path) === entry) ephemeralReads.delete(path);
  });
  return entry.promise;
}

export function takeEphemeralRead<T = unknown>(path: string): Promise<T> | null {
  const entry = ephemeralReads.get(path);
  if (!entry) return null;
  ephemeralReads.delete(path);
  if (Date.now() - entry.at >= EPHEMERAL_READ_TTL_MS) return null;
  if (entry.owner !== cacheOwner()) {
    clearEphemeralReads();
    return null;
  }
  return entry.promise as Promise<T>;
}

export function apiCached<T>(path: string, force = false): Promise<T> {
  if (path.startsWith("/api/notifications")) return api<T>(path);
  const pending = inflight.get(path);
  if (!force && pending) return pending as Promise<T>;
  const cached = dataCache.get(path);
  const cachedAt = cacheTimes.get(path) ?? 0;
  if (!force && cached !== undefined && Date.now() - cachedAt < FRESH_DEDUPE_MS) {
    return Promise.resolve(cached as T);
  }
  const generation = (requestGeneration.get(path) ?? 0) + 1;
  requestGeneration.set(path, generation);
  const epoch = cacheEpoch;
  const p = api<T>(path)
    .then((json) => {
      if (cacheEpoch === epoch && requestGeneration.get(path) === generation) {
        dataCache.set(path, json);
        const now = Date.now();
        cacheTimes.set(path, now);
        cacheStoredAt.set(path, now);
        scheduleCachePersist();
      }
      return json;
    })
    .finally(() => { if (inflight.get(path) === p) inflight.delete(path); });
  inflight.set(path, p);
  return p as Promise<T>;
}

// Drops cached reads this client knows are wrong because it just changed or
// deleted what they describe. Storage is rewritten at once, so a reload right
// after cannot paint them either. A read still in flight may predate the
// change, so it is no longer shared and cannot write its result back.
export function forgetReads(paths: string[]) {
  hydrateReadCache();
  for (const path of paths) {
    dataCache.delete(path);
    cacheTimes.delete(path);
    cacheStoredAt.delete(path);
    inflight.delete(path);
    requestGeneration.set(path, (requestGeneration.get(path) ?? 0) + 1);
  }
  persistReadCache();
}

function subscribeReadUpdates(listener: (path: string) => void) {
  readUpdateListeners.add(listener);
  return () => { readUpdateListeners.delete(listener); };
}

export function patchReadCache<T>(path: string, updater: (current: T) => T): void {
  if (!dataCache.has(path)) return;
  const current = dataCache.get(path) as T;
  const next = updater(current);
  dataCache.set(path, next);
  const now = Date.now();
  cacheTimes.set(path, now);
  cacheStoredAt.set(path, now);
  scheduleCachePersist();
  for (const listener of [...readUpdateListeners]) listener(path);
}

function applyWriteResult(path: string, json: unknown) {
  const match = /^\/api\/groups\/(\d+)\/expenses$/.exec(path);
  const expense = (json as { expense?: { id?: number } } | null)?.expense;
  if (!match || !expense?.id) return;
  const prefix = `/api/groups/${match[1]}/expenses?`;
  for (const [key, value] of dataCache) {
    if (!key.startsWith(prefix)) continue;
    const params = new URLSearchParams(key.slice(prefix.length));
    if ([...params.keys()].some((name) => name !== "limit")) continue;
    const page = value as { expenses?: { id: number }[]; hasMore?: boolean };
    dataCache.set(key, {
      ...page,
      expenses: [expense, ...(page.expenses ?? []).filter((item) => item.id !== expense.id)],
    });
    const now = Date.now();
    cacheTimes.set(key, now);
    cacheStoredAt.set(key, now);
    requestGeneration.set(key, (requestGeneration.get(key) ?? 0) + 1);
    inflight.delete(key);
    for (const listener of [...readUpdateListeners]) listener(key);
  }
  scheduleCachePersist();
}

// Expense details are read from these. The record carries the version an edit
// or delete must send, so a copy from before this client's own edit would show
// the old values and get that delete refused as a conflicting change.
const expenseDetailReads = (id: number) => [`/api/expenses/${id}`, `/api/expenses/${id}/history`];

/** After this client edits an expense: drop its cached details and read the saved ones. */
export function refreshExpenseDetails(id: number) {
  const paths = expenseDetailReads(id);
  forgetReads(paths);
  for (const path of paths) apiCached(path, true).catch(() => {});
}

/** After this client deletes an expense: nothing cached may show it again. */
export function forgetExpenseDetails(id: number) {
  forgetReads([...expenseDetailReads(id), `/api/expenses/${id}/comments`]);
}

interface ReadState<T> { path: string; data: T | null; error: string | null; status: number | null; settled: boolean }

// What a read hook shows when it starts showing `path`: the cached payload,
// painted while the fresh read runs. A hook that showed this path before keeps
// its own state only while the cache still holds that same payload; a newer
// read, or a forgotten one (see forgetReads), must not reappear from memory.
export function stateOnShow<T>(current: ReadState<T>, path: string, cached: T | null): ReadState<T> {
  if (current.path === path ? current.data === cached : cached === null) return current;
  return { path, data: cached, error: null, status: null, settled: false };
}

// Money formatting lives in the framework-agnostic money lib so server routes
// and client components share one implementation.
export { fmtMoney, amountInputToCents } from "./money";

export function fmtDate(d: string | Date): string {
  const date = typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d)
    ? new Date(d.slice(0, 10) + "T00:00:00")
    : new Date(d);
  return date.toLocaleDateString(
    "en-US",
    { month: "short", day: "numeric", year: "numeric" }
  );
}

export function fmtTime(d: string | Date): string {
  return new Date(d).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function todayStr(): string {
  return localDateStr(new Date());
}

export interface Unread {
  messages: number;
  activity: number;
  nudges: number;
  requests: number;
  balances: number;
  notifications: number;
}

export interface SyncCursors {
  activityCursor: number;
  messageCursor: number;
  nudgeCursor: number;
  requestCursor: number;
  notificationCursor: number;
  unread?: Unread;
}

// Mark a read scope ('activity', 'msg:group:<id>', 'msg:dm:<friendId>') seen up
// to lastId. Fire-and-forget — a failed mark just leaves the badge until the
// next view.
export function markRead(scope: string, lastId: number): Promise<void> {
  if (scope === "activity" && lastSync?.unread && lastSync.unread.activity > 0) {
    lastSync = { ...lastSync, unread: { ...lastSync.unread, activity: 0 } };
    if (!document.hidden) for (const listener of [...syncListeners]) listener(lastSync);
  }
  const groupScope = scope.startsWith("msg:group:");
  if (groupScope) {
    window.dispatchEvent(new CustomEvent("splitwisest:group-read", { detail: { groupId: Number(scope.slice("msg:group:".length)) } }));
  }
  return api("/api/read", { body: { scope, lastId }, sync: false }).then(() => {}).catch(() => {});
}

// --- Shared sync poller ----------------------------------------------------
// One module-level loop polls /api/sync and fans the cursors out to every
// subscriber. Previously each useUnread/useSync/useApiData instance ran its
// own polling loop, so a busy page issued the same request several times per
// tick. The loop runs only while at least one subscriber is mounted.
const SYNC_INTERVAL_MS = 4000;
const SYNC_IDLE_MS = 120_000;
const INPUT_EVENTS = ["pointerdown", "keydown", "touchstart", "scroll", "wheel"] as const;
const RESUME_EVENTS = ["pageshow", "focus", "online"] as const;
const syncListeners = new Set<(c: SyncCursors) => void>();
let lastSync: SyncCursors | null = null;
let syncAccountVersion = 0;
let syncLoopRunning = false;
let syncLoggedOut = false;
let syncInFlight = false;
let syncRequested = false;
let syncTimer: ReturnType<typeof setTimeout> | null = null;
let lastInputAt: number | null = null;
let lastSyncAt: number | null = null;

function clearSyncTimer() {
  if (syncTimer !== null) clearTimeout(syncTimer);
  syncTimer = null;
}

function scheduleSyncPoll(delay: number) {
  if (syncTimer !== null) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void pollSync();
  }, Math.max(0, delay));
}

function hasRecentInput() {
  return lastInputAt !== null && Date.now() - lastInputAt < SYNC_IDLE_MS;
}

export function requestSync(afterCurrent = false) {
  if (!syncLoopRunning || syncLoggedOut || syncInFlight && !afterCurrent) return;
  syncRequested = true;
  clearSyncTimer();
  void pollSync();
}

async function pollSync() {
  clearSyncTimer();
  if (!syncLoopRunning || syncLoggedOut || syncInFlight || document.hidden) return;
  if (!syncRequested && !hasRecentInput()) return;
  syncRequested = false;
  syncInFlight = true;
  lastSyncAt = Date.now();
  const accountVersion = syncAccountVersion;
  try {
    const c = await api<SyncCursors>("/api/sync");
    if (accountVersion === syncAccountVersion && !syncLoggedOut) {
      lastSync = c;
      if (!document.hidden) for (const listener of [...syncListeners]) listener(c);
    }
  } catch (error) {
    if (error instanceof ApiClientError && error.status === 401 && accountVersion === syncAccountVersion) {
      syncLoggedOut = true;
      lastSync = null;
      syncAccountVersion++;
    }
  } finally {
    syncInFlight = false;
    lastSyncAt = Date.now();
    if (syncLoopRunning && !syncLoggedOut && !document.hidden) {
      if (syncRequested) void pollSync();
      else if (hasRecentInput()) {
        scheduleSyncPoll(Math.min(SYNC_INTERVAL_MS, SYNC_IDLE_MS - (Date.now() - lastInputAt!)));
      }
    }
  }
}

function onSyncInput() {
  if (document.hidden) return;
  const wasActive = hasRecentInput();
  lastInputAt = Date.now();
  if (wasActive) return;
  if (syncInFlight || lastSyncAt !== null && Date.now() - lastSyncAt < SYNC_INTERVAL_MS) {
    scheduleSyncPoll(SYNC_INTERVAL_MS - (lastSyncAt === null ? 0 : Date.now() - lastSyncAt));
    return;
  }
  requestSync();
}

function onSyncResume() {
  if (document.hidden) {
    clearSyncTimer();
    return;
  }
  lastInputAt = Date.now();
  requestSync();
}

function onSyncRefresh() {
  requestSync(true);
}

function ensureSyncLoop() {
  if (syncLoopRunning) return;
  syncLoopRunning = true;
  for (const event of INPUT_EVENTS) window.addEventListener(event, onSyncInput, { passive: true, capture: true });
  for (const event of RESUME_EVENTS) window.addEventListener(event, onSyncResume);
  window.addEventListener("splitwisest:sync", onSyncRefresh);
  document.addEventListener("visibilitychange", onSyncResume);
  if (syncInFlight || lastSyncAt !== null && Date.now() - lastSyncAt < SYNC_INTERVAL_MS) {
    if (!syncInFlight) syncRequested = true;
    scheduleSyncPoll(SYNC_INTERVAL_MS - (lastSyncAt === null ? 0 : Date.now() - lastSyncAt));
    return;
  }
  requestSync();
}

export function resetSyncStateForTests() {
  lastSyncAt = null;
}

function subscribeSync(listener: (c: SyncCursors) => void): () => void {
  syncListeners.add(listener);
  ensureSyncLoop();
  return () => {
    syncListeners.delete(listener);
    if (syncListeners.size > 0) return;
    syncLoopRunning = false;
    syncRequested = false;
    clearSyncTimer();
    for (const event of INPUT_EVENTS) window.removeEventListener(event, onSyncInput, true);
    for (const event of RESUME_EVENTS) window.removeEventListener(event, onSyncResume);
    window.removeEventListener("splitwisest:sync", onSyncRefresh);
    document.removeEventListener("visibilitychange", onSyncResume);
  };
}

// Exposes the latest unread counts for nav badges via the shared sync poller.
export function useUnread(): Unread {
  const [unread, setUnread] = useState<Unread>(
    () => lastSync?.unread ?? { messages: 0, activity: 0, nudges: 0, requests: 0, balances: 0, notifications: 0 }
  );
  useEffect(() => subscribeSync((c) => {
    if (!c.unread) return;
    const u = c.unread;
    // Keep the previous object when counts are unchanged so the shell doesn't
    // re-render (and repaint) on every poll tick.
    setUnread((prev) =>
      prev.messages === u.messages && prev.activity === u.activity && prev.nudges === u.nudges &&
      prev.requests === u.requests && prev.balances === u.balances && prev.notifications === u.notifications ? prev : u
    );
  }), []);
  return unread;
}

// Invokes onChange when a sync cursor advances. Scoped data can opt into every
// response so a lower global activity ID cannot hide a later commit.
export function useSync(onChange: ((c: SyncCursors, prev: SyncCursors) => void) | undefined,
  everyResponse = false) {
  const enabled = !!onChange;
  const last = useRef<SyncCursors | null>(null);
  const cb = useRef(onChange);
  useEffect(() => {
    cb.current = onChange;
  }, [onChange]);
  useEffect(() => {
    if (!enabled) return;
    return subscribeSync((c) => {
      const prev = last.current;
      last.current = c;
      if (everyResponse || prev && (
        c.activityCursor !== prev.activityCursor ||
        c.messageCursor !== prev.messageCursor ||
        c.nudgeCursor !== prev.nudgeCursor ||
        c.requestCursor !== prev.requestCursor || c.notificationCursor !== prev.notificationCursor ||
        c.unread?.notifications !== prev.unread?.notifications
      )) {
        cb.current?.(c, prev ?? c);
      }
    });
  }, [enabled, everyResponse]);
}

// Fetches `path`, refreshes on every sync tick, and exposes a manual reload.
// `debounceMs` delays the fetch (used for search-as-you-type). Existing pages
// can keep rendering skeletons off `data === null`, while newer flows can show
// the returned error instead of looking like they are loading forever.
export function useApiData<T>(
  path: string,
  debounceMs = 0,
  opts: { sync?: false | keyof SyncCursors | (keyof SyncCursors)[]; enabled?: boolean } = {}
): { data: T | null; error: string | null; status: number | null; settled: boolean; reload: () => void; reloadFresh: () => void;
  reloadFreshCoalesced: () => void } {
  const enabled = opts.enabled !== false;
  // `settled` turns true once a fetch for this path has finished, success or failure.
  const [state, setState] = useState<ReadState<T>>({
    path,
    data: null,
    error: null,
    status: null,
    settled: false,
  });
  const requestSeq = useRef(0);
  const active = useRef<{ path: string; queued: boolean } | null>(null);
  const lastDebounceFireAt = useRef<number | null>(null);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchData = useCallback(function fetchData(force: boolean, coalesce = false): void {
    const requestedPath = path;
    if (coalesce && active.current?.path === requestedPath) {
      active.current.queued = true;
      return;
    }
    const request = { path: requestedPath, queued: false };
    active.current = request;
    const seq = ++requestSeq.current;
    apiCached<T>(path, force)
      .then((next) => {
        if (seq !== requestSeq.current) return;
        setState({ path: requestedPath, data: next, error: null, status: 200, settled: true });
      })
      .catch((err) => {
        if (seq !== requestSeq.current) return;
        const stale = cacheGet<T>(requestedPath);
        setState({
          path: requestedPath,
          data: stale,
          error: stale ? null : err instanceof ApiClientError ? err.message : "Could not load data",
          status: err instanceof ApiClientError ? err.status : null,
          settled: true,
        });
      })
      .finally(() => {
        if (active.current !== request) return;
        active.current = null;
        if (request.queued) fetchData(true, true);
      });
  }, [path]);
  const reload = useCallback(() => fetchData(false), [fetchData]);
  const reloadFresh = useCallback(() => fetchData(true), [fetchData]);
  const reloadFreshCoalesced = useCallback(() => fetchData(true, true), [fetchData]);
  useEffect(() => () => {
    if (active.current?.path === path) active.current = null;
    requestSeq.current++;
  }, [path]);
  useLayoutEffect(() => {
    if (!enabled) return;
    hydrateReadCache();
    const cached = cacheGet<T>(path);
    // A layout update replaces the server skeleton before the first paint.
    setState((current) => stateOnShow(current, path, cached));
  }, [path, enabled]);
  useEffect(() => {
    if (!enabled) return;
    if (debounceMs <= 0) {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
      lastDebounceFireAt.current = null;
      reload();
      return;
    }
    const now = Date.now();
    const last = lastDebounceFireAt.current;
    if (last === null || now - last >= debounceMs) {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
      lastDebounceFireAt.current = now;
      reload();
      return;
    }
    if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);
    debounceTimer.current = setTimeout(() => {
      debounceTimer.current = null;
      lastDebounceFireAt.current = Date.now();
      reload();
    }, Math.max(0, debounceMs - (now - last)));
    return () => {
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
    };
  }, [reload, debounceMs, enabled]);
  useEffect(() => subscribeReadUpdates((updatedPath) => {
    if (updatedPath !== path) return;
    const next = dataCache.get(path) as T | undefined;
    if (next !== undefined) setState({ path, data: next, error: null, status: 200, settled: true });
  }), [path]);
  const syncKeys =
    opts.sync === false ? null : Array.isArray(opts.sync) ? opts.sync : opts.sync ? [opts.sync] : null;
  useSync(
    !enabled || opts.sync === false
      ? undefined
      : syncKeys
        ? (c, prev) => {
            if (syncKeys.some((key) => c[key] !== prev[key])) reload();
          }
        : reload
  );
  // While the fresh fetch is in flight (or after a path change), serve the
  // last cached payload for this path so navigation renders instantly.
  const cached = (dataCache.get(path) as T | undefined) ?? null;
  return {
    data: enabled ? state.path === path ? state.data ?? cached : cached : null,
    error: enabled && state.path === path ? state.error : null,
    status: enabled && state.path === path ? state.status : null,
    settled: enabled && state.path === path && state.settled,
    reload,
    reloadFresh,
    reloadFreshCoalesced,
  };
}

// Form submission state for modals: tracks error + busy and wraps a submit in
// the canonical try/catch that unwraps ApiClientError to a user-facing message.
export function useFormState() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn: () => Promise<void>, fallback: string) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : fallback);
    } finally {
      setBusy(false);
    }
  }, []);
  return { error, setError, busy, run };
}

// String-valued filter bar state: per-key onChange setters, a reset, and an
// `active` flag (any field non-empty). Used by the expense list filter UIs.
export function useFilters<T extends Record<string, string>>(initial: T) {
  const [filters, setFilters] = useState(initial);
  const setFilter = (k: keyof T) => (e: { target: { value: string } }) =>
    setFilters((f) => ({ ...f, [k]: e.target.value }));
  const reset = () => setFilters(initial);
  return { filters, setFilter, reset, active: Object.values(filters).some(Boolean) };
}

interface MeUser { id: number; username: string; displayName: string; inviteCode: string }

export function useMe() {
  const { data } = useApiData<{ user: MeUser }>("/api/me", 0, { sync: false });
  return data?.user ?? null;
}

export { CURRENCIES } from "./currencies";
