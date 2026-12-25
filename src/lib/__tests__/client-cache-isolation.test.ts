import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Regression coverage for cross-account read-cache isolation across multi-tab
// owner changes, single-tab soft-nav auth transitions, and 403/404 responses.

type Deps = unknown[] | undefined;
type PendingEffect = { effect: () => void | (() => void); deps: Deps };
type CommittedEffect = { deps: Deps; cleanup?: () => void };

const runtime = vi.hoisted(() => {
  const sameDeps = (a: unknown[] | undefined, b: unknown[] | undefined) => {
    if (!a || !b) return false;
    return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  };
  return {
    sameDeps,
    index: 0,
    slots: [] as unknown[],
    pending: [] as PendingEffect[],
    committed: [] as CommittedEffect[],
  };
});

vi.mock("react", () => ({
  useRef: (initial: unknown) => {
    const index = runtime.index++;
    if (!(index in runtime.slots)) runtime.slots[index] = { current: initial };
    return runtime.slots[index] as { current: unknown };
  },
  useState: (initial: unknown) => {
    const index = runtime.index++;
    if (!(index in runtime.slots)) {
      runtime.slots[index] = { value: typeof initial === "function" ? (initial as () => unknown)() : initial };
    }
    const slot = runtime.slots[index] as { value: unknown };
    const setValue = (next: unknown) => {
      slot.value = typeof next === "function" ? (next as (previous: unknown) => unknown)(slot.value) : next;
    };
    return [slot.value, setValue];
  },
  useCallback: (callback: unknown, deps: Deps) => {
    const index = runtime.index++;
    const slot = runtime.slots[index] as { callback: unknown; deps: Deps } | undefined;
    if (slot && runtime.sameDeps(slot.deps, deps)) return slot.callback;
    runtime.slots[index] = { callback, deps };
    return callback;
  },
  useEffect: (effect: () => void | (() => void), deps?: Deps) => {
    runtime.pending.push({ effect, deps });
  },
  useLayoutEffect: (effect: () => void | (() => void), deps?: Deps) => {
    runtime.pending.push({ effect, deps });
  },
}));

type Client = typeof import("../client");

const READ_CACHE_KEY = "splitwisest.read-cache.v1";
const BUILD_ID = "build-v1";
const ALICE_OWNER = "101";
const BOB_OWNER = "202";

const ALICE_GROUPS = { groups: [{ id: 13, name: "Alice Private Retreat", currency: "USD" }] };
const ALICE_GROUP_DETAIL = {
  group: { id: 13, name: "Alice Private Retreat", currency: "USD" },
  members: [{ id: 101, displayName: "Alice Chen" }],
  balances: [],
  suggestions: [],
};
const ALICE_CHATS = {
  conversations: [{ kind: "group", groupId: 13, title: "Alice Private Retreat", lastMessage: "Secret gate code 4821" }],
  aiChats: [],
};
const BOB_GROUPS = { groups: [{ id: 24, name: "Bob Weekend Soccer", currency: "USD" }] };
const BOB_SYNC = {
  activityCursor: 2,
  messageCursor: 1,
  nudgeCursor: 0,
  requestCursor: 0,
  notificationCursor: 0,
  unread: { messages: 0, activity: 1, nudges: 0, requests: 0, balances: 0, notifications: 0 },
};
const ALICE_SYNC = {
  activityCursor: 55,
  messageCursor: 19,
  nudgeCursor: 3,
  requestCursor: 1,
  notificationCursor: 4,
  unread: { messages: 4, activity: 7, nudges: 1, requests: 1, balances: 2, notifications: 3 },
};

let store: Map<string, string>;
let doc: EventTarget & { hidden: boolean; cookie: string };
let win: EventTarget & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};
let loc: { pathname: string; href: string };
let idleCallbacks: Map<number, () => void>;
let nextIdleId: number;

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function renderHook<T>(hook: () => T): T {
  runtime.index = 0;
  runtime.pending = [];
  const result = hook();
  const previous = runtime.committed;
  const next: CommittedEffect[] = [];
  runtime.pending.forEach((entry, index) => {
    const old = previous[index];
    if (old && runtime.sameDeps(old.deps, entry.deps)) {
      next.push(old);
      return;
    }
    old?.cleanup?.();
    const cleanup = entry.effect();
    next.push({ deps: entry.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined });
  });
  for (let index = runtime.pending.length; index < previous.length; index += 1) {
    previous[index].cleanup?.();
  }
  runtime.committed = next;
  return result;
}

function unmountHook() {
  for (const entry of [...runtime.committed].reverse()) entry.cleanup?.();
  runtime.committed = [];
  runtime.slots = [];
}

function flushIdleCallbacks() {
  for (const [id, cb] of [...idleCallbacks]) {
    idleCallbacks.delete(id);
    cb();
  }
}

async function flushMicrotasks() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function readStoredCache(): { owner: string; build: string; entries: [string, unknown, number][] } | null {
  const raw = store.get(READ_CACHE_KEY);
  return raw ? JSON.parse(raw) : null;
}

function dispatchStorage(key: string | null, newValue: string | null) {
  const event = Object.assign(new Event("storage"), { key, newValue });
  win.dispatchEvent(event);
}

beforeEach(() => {
  vi.resetModules();
  process.env.NEXT_PUBLIC_BUILD_ID = BUILD_ID;
  runtime.index = 0;
  runtime.slots = [];
  runtime.pending = [];
  runtime.committed = [];
  store = new Map();
  idleCallbacks = new Map();
  nextIdleId = 1;
  doc = Object.assign(new EventTarget(), { hidden: false, cookie: `sw_cache_owner=${ALICE_OWNER}` });
  win = Object.assign(new EventTarget(), {
    requestIdleCallback: (cb: () => void) => {
      const id = nextIdleId++;
      idleCallbacks.set(id, cb);
      return id;
    },
    cancelIdleCallback: (id: number) => {
      idleCallbacks.delete(id);
    },
  });
  loc = { pathname: "/groups", href: "" };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", loc);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  });
});

afterEach(() => {
  unmountHook();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.NEXT_PUBLIC_BUILD_ID;
});

describe("multi-tab cross-account cache isolation", () => {
  it("aborts a pending scheduled persist when sw_cache_owner changes to another account", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/groups") return jsonResponse(ALICE_GROUPS);
      if (path === "/api/groups/13") return jsonResponse(ALICE_GROUP_DETAIL);
      return jsonResponse({});
    }));
    const client: Client = await import("../client");

    await client.apiCached("/api/groups");
    await client.apiCached("/api/groups/13");
    expect(idleCallbacks.size).toBe(1);

    // Simulate Tab 2 signing in as Bob before Tab 1's queued idle persist runs.
    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    store.set(READ_CACHE_KEY, JSON.stringify({
      owner: BOB_OWNER,
      build: BUILD_ID,
      entries: [["/api/groups", BOB_GROUPS, Date.now()]],
    }));

    flushIdleCallbacks();

    const stored = readStoredCache();
    expect(stored?.owner).toBe(BOB_OWNER);
    expect(stored?.entries.map(([path]) => path)).toEqual(["/api/groups"]);
    expect(stored?.entries[0][1]).toEqual(BOB_GROUPS);
    expect(JSON.stringify(stored)).not.toContain("Alice Private Retreat");
    expect(client.cacheGet("/api/groups/13")).toBeNull();
  });

  it("clears User A caches, ephemeral reads, and sync state on tab focus without re-stamping under User B", async () => {
    let activeOwner = ALICE_OWNER;
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/sync") return jsonResponse(activeOwner === ALICE_OWNER ? ALICE_SYNC : BOB_SYNC);
      if (path === "/api/groups") return jsonResponse(activeOwner === ALICE_OWNER ? ALICE_GROUPS : BOB_GROUPS);
      if (path === "/api/groups/13") return jsonResponse(ALICE_GROUP_DETAIL);
      if (path === "/api/conversations") return jsonResponse(ALICE_CHATS);
      if (path === "/api/notifications?unread=0") return jsonResponse({ notifications: [{ id: 1 }], unreadCount: 1 });
      return jsonResponse({});
    }));
    const client: Client = await import("../client");

    const syncSeen: number[] = [];
    renderHook(() => {
      client.useSync((c) => syncSeen.push(c.activityCursor), true);
      return client.useUnread();
    });
    await client.apiCached("/api/groups");
    await client.apiCached("/api/groups/13");
    await client.apiCached("/api/conversations");
    client.warmEphemeralRead("/api/notifications?unread=0");
    await flushMicrotasks();
    flushIdleCallbacks();

    expect(syncSeen).toEqual([55]);
    expect(readStoredCache()?.owner).toBe(ALICE_OWNER);

    // Tab 2 logs out Alice and signs in as Bob without delivering a storage event yet.
    activeOwner = BOB_OWNER;
    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    store.delete(READ_CACHE_KEY);

    // Focusing Tab 1 triggers sync resume, then Tab 1 reads /api/groups for Bob and persists.
    win.dispatchEvent(new Event("focus"));
    await flushMicrotasks();
    await client.apiCached("/api/groups");
    flushIdleCallbacks();

    expect(client.cacheGet("/api/groups/13")).toBeNull();
    expect(client.cacheGet("/api/conversations")).toBeNull();
    expect(client.takeEphemeralRead("/api/notifications?unread=0")).toBeNull();
    expect(syncSeen).toEqual([55, 2]);
    const unreadAfterSwitch = renderHook(() => {
      client.useSync((c) => syncSeen.push(c.activityCursor), true);
      return client.useUnread();
    });
    expect(unreadAfterSwitch.messages).toBe(0);

    const stored = readStoredCache();
    expect(stored?.owner).toBe(BOB_OWNER);
    expect(stored?.entries.map(([path]) => path)).toEqual(["/api/groups"]);
    expect(JSON.stringify(stored)).not.toContain("Alice Private Retreat");
    expect(JSON.stringify(stored)).not.toContain("Secret gate code 4821");
  });

  it("does not re-stamp User A entries when forgetReads or patchReadCache runs after a cookie switch", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/groups") return jsonResponse(ALICE_GROUPS);
      if (path === "/api/groups/13") return jsonResponse(ALICE_GROUP_DETAIL);
      if (path === "/api/conversations") return jsonResponse(ALICE_CHATS);
      return jsonResponse({});
    }));
    const client: Client = await import("../client");

    // Mount hydration must run first so cacheHydrated is true before the switch.
    client.hydrateReadCache();
    await client.apiCached("/api/groups");
    await client.apiCached("/api/groups/13");
    await client.apiCached("/api/conversations");
    flushIdleCallbacks();

    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    store.set(READ_CACHE_KEY, JSON.stringify({
      owner: BOB_OWNER,
      build: BUILD_ID,
      entries: [["/api/groups", BOB_GROUPS, Date.now()]],
    }));

    client.patchReadCache<typeof ALICE_GROUPS>("/api/groups", (current) => ({
      groups: [...current.groups, { id: 99, name: "Patched Alice Group", currency: "USD" }],
    }));
    client.forgetReads(["/api/groups/13"]);
    flushIdleCallbacks();

    const stored = readStoredCache();
    expect(stored?.owner).toBe(BOB_OWNER);
    expect(stored?.entries.map(([path]) => path)).toEqual(["/api/groups"]);
    expect(stored?.entries[0][1]).toEqual(BOB_GROUPS);
    expect(JSON.stringify(stored)).not.toContain("Alice Private Retreat");
    expect(JSON.stringify(stored)).not.toContain("Patched Alice Group");
    expect(JSON.stringify(stored)).not.toContain("Secret gate code 4821");
  });

  it("reacts to window storage events for READ_CACHE_KEY while ignoring unrelated keys", async () => {
    let releaseConv!: (body: unknown) => void;
    let groupFetches = 0;
    vi.stubGlobal("fetch", vi.fn((path: string) => {
      if (path === "/api/groups/13") {
        groupFetches += 1;
        return Promise.resolve(jsonResponse(ALICE_GROUP_DETAIL));
      }
      if (path === "/api/conversations") {
        return new Promise((resolve) => {
          releaseConv = (body) => resolve(jsonResponse(body));
        });
      }
      return Promise.resolve(jsonResponse({}));
    }));
    const client: Client = await import("../client");

    renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    await flushMicrotasks();
    let view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.data).toEqual(ALICE_GROUP_DETAIL);
    expect(groupFetches).toBe(1);

    // Unrelated localStorage keys must leave Alice's cache intact.
    dispatchStorage("nav.groupsOpen", "0");
    expect(client.cacheGet("/api/groups/13")).toEqual(ALICE_GROUP_DETAIL);

    const inflightConv = client.apiCached("/api/conversations");

    // Another tab logs out (cookie cleared + READ_CACHE_KEY removed).
    doc.cookie = "";
    store.delete(READ_CACHE_KEY);
    dispatchStorage(READ_CACHE_KEY, null);

    expect(client.cacheGet("/api/groups/13")).toBeNull();
    view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.data).toBeNull();
    expect(groupFetches).toBe(1);

    releaseConv(ALICE_CHATS);
    await expect(inflightConv).rejects.toThrow("Cache owner changed");
    expect(client.cacheGet("/api/conversations")).toBeNull();
  });

  it("reloads same-account tabs instead of freezing when another tab clears READ_CACHE_KEY", async () => {
    let groupFetches = 0;
    const freshDetail = {
      ...ALICE_GROUP_DETAIL,
      group: { ...ALICE_GROUP_DETAIL.group, name: "Alice Private Retreat (Updated)" },
    };
    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      if (path === "/api/groups/13") {
        groupFetches += 1;
        return jsonResponse(groupFetches === 1 ? ALICE_GROUP_DETAIL : freshDetail);
      }
      return jsonResponse({});
    }));
    const client: Client = await import("../client");

    renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    await flushMicrotasks();
    expect(groupFetches).toBe(1);

    // Same-account tab removes READ_CACHE_KEY (for example on password change or build-ID mismatch).
    store.delete(READ_CACHE_KEY);
    dispatchStorage(READ_CACHE_KEY, null);
    await flushMicrotasks();

    expect(groupFetches).toBe(2);
    let view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.data).toEqual(freshDetail);

    // Hidden same-account tab clears immediately and defers refetch until visible.
    doc.hidden = true;
    store.delete(READ_CACHE_KEY);
    dispatchStorage(READ_CACHE_KEY, null);
    expect(groupFetches).toBe(2);
    view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.data).toBeNull();

    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(groupFetches).toBe(3);
    view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.data).toEqual(freshDetail);
  });
});

describe("single-tab soft-nav logout/login inflight isolation", () => {
  it("clears inflight GETs on logout/login and rejects User A's late response", async () => {
    const pendingGroups: Array<(resp: ReturnType<typeof jsonResponse>) => void> = [];
    vi.stubGlobal("fetch", vi.fn((path: string, init?: { method?: string }) => {
      if (path === "/api/auth/logout") {
        doc.cookie = "";
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (path === "/api/auth/login") {
        doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (path === "/api/groups" && (!init?.method || init.method === "GET")) {
        return new Promise((resolve) => {
          pendingGroups.push(resolve);
        });
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    }));
    const client: Client = await import("../client");

    const aliceReq = client.apiCached<typeof ALICE_GROUPS>("/api/groups");
    expect(pendingGroups).toHaveLength(1);

    await client.api("/api/auth/logout", { method: "POST" });
    await client.api("/api/auth/login", { body: { username: "bob", password: "pw" } });

    const bobReq = client.apiCached<typeof BOB_GROUPS>("/api/groups");
    expect(bobReq).not.toBe(aliceReq);
    expect(pendingGroups).toHaveLength(2);

    pendingGroups[1](jsonResponse(BOB_GROUPS));
    await expect(bobReq).resolves.toEqual(BOB_GROUPS);

    pendingGroups[0](jsonResponse(ALICE_GROUPS));
    await expect(aliceReq).rejects.toThrow("Cache owner changed");

    flushIdleCallbacks();
    expect(client.cacheGet("/api/groups")).toEqual(BOB_GROUPS);
    const stored = readStoredCache();
    expect(stored?.owner).toBe(BOB_OWNER);
    expect(stored?.entries).toHaveLength(1);
    expect(stored?.entries[0][1]).toEqual(BOB_GROUPS);
  });

  it("ignores a late 401 from User A's revoked session after User B logs in", async () => {
    let releaseAlice!: (resp: ReturnType<typeof jsonResponse>) => void;
    vi.stubGlobal("fetch", vi.fn((path: string) => {
      if (path === "/api/auth/logout") {
        doc.cookie = "";
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (path === "/api/auth/login") {
        doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (path === "/api/groups") {
        return new Promise((resolve) => {
          releaseAlice = resolve;
        });
      }
      if (path === "/api/me") {
        return Promise.resolve(jsonResponse({ user: { id: 202, username: "bob", displayName: "Bob Rivera" } }));
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    }));
    const client: Client = await import("../client");

    const aliceReq = client.apiCached("/api/groups");
    await client.api("/api/auth/logout", { method: "POST" });
    await client.api("/api/auth/login", { body: { username: "bob", password: "pw" } });
    await client.apiCached("/api/me");

    releaseAlice(jsonResponse({ error: "Not authenticated" }, 401));
    await expect(aliceReq).rejects.toThrow("Cache owner changed");

    expect(loc.href).toBe("");
    expect(doc.cookie).toBe(`sw_cache_owner=${BOB_OWNER}`);
    expect(client.cacheGet("/api/me")).toEqual({ user: { id: 202, username: "bob", displayName: "Bob Rivera" } });
  });

  it("separates inflight GETs by owner tag even if sw_cache_owner switches in another tab without clearReadCache", async () => {
    const pending: Array<(resp: ReturnType<typeof jsonResponse>) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { pending.push(resolve); })));
    const client: Client = await import("../client");

    const aliceReq = client.apiCached<typeof ALICE_GROUPS>("/api/groups");
    expect(pending).toHaveLength(1);

    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;

    const bobReq = client.apiCached<typeof BOB_GROUPS>("/api/groups");
    expect(bobReq).not.toBe(aliceReq);
    expect(pending).toHaveLength(2);

    pending[0](jsonResponse(ALICE_GROUPS));
    await expect(aliceReq).rejects.toThrow("Cache owner changed");
    expect(client.cacheGet("/api/groups")).toBeNull();

    pending[1](jsonResponse(BOB_GROUPS));
    await expect(bobReq).resolves.toEqual(BOB_GROUPS);
    expect(client.cacheGet("/api/groups")).toEqual(BOB_GROUPS);
  });

  it("rejects uncached GETs (notifications, warm reads, incremental chat) when the owner changes mid-flight", async () => {
    const pending: Array<{ path: string; resolve: (resp: ReturnType<typeof jsonResponse>) => void }> = [];
    vi.stubGlobal("fetch", vi.fn((path: string) => new Promise((resolve) => {
      pending.push({ path, resolve });
    })));
    const client: Client = await import("../client");

    const notifCached = client.apiCached("/api/notifications?unread=0");
    const warmNotif = client.warmEphemeralRead("/api/notifications?unread=1");
    const chatSince = client.api("/api/groups/13/messages?since=5");
    expect(pending).toHaveLength(3);

    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;

    pending[0].resolve(jsonResponse({ notifications: [{ id: 9, title: "Alice private alert" }], unreadCount: 1 }));
    pending[1].resolve(jsonResponse({ notifications: [{ id: 10, title: "Alice warm alert" }], unreadCount: 1 }));
    pending[2].resolve(jsonResponse({ messages: [{ id: 6, body: "Secret gate code 4821" }] }));

    await expect(notifCached).rejects.toThrow("Cache owner changed");
    await expect(warmNotif).rejects.toThrow("Cache owner changed");
    await expect(chatSince).rejects.toThrow("Cache owner changed");
  });

  it.each([
    ["HTTP 500", () => Promise.resolve(jsonResponse({ error: "Upstream failure" }, 500))],
    ["network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("drops a stale-owner %s instead of overwriting the new account's load in useApiData", async (_label, makeFailure) => {
    let releaseAlice!: () => void;
    let releaseBob!: () => void;
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      call += 1;
      if (call === 1) {
        return new Promise((resolve, reject) => {
          releaseAlice = () => {
            makeFailure().then(resolve, reject);
          };
        });
      }
      return new Promise((resolve) => {
        releaseBob = () => resolve(jsonResponse(BOB_GROUPS));
      });
    }));
    const client: Client = await import("../client");

    renderHook(() => client.useApiData<typeof BOB_GROUPS>("/api/groups", 0, { sync: false }));
    expect(call).toBe(1);

    // Tab 2 switches to Bob before Alice's in-flight request fails.
    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    releaseAlice();
    await flushMicrotasks();

    // While Bob's replacement request is still in flight, Alice's error must not appear.
    let view = renderHook(() => client.useApiData<typeof BOB_GROUPS>("/api/groups", 0, { sync: false }));
    expect(call).toBe(2);
    expect(view.error).toBeNull();
    expect(view.status).toBeNull();
    expect(view.settled).toBe(false);

    releaseBob();
    await flushMicrotasks();

    view = renderHook(() => client.useApiData<typeof BOB_GROUPS>("/api/groups", 0, { sync: false }));
    expect(view.error).toBeNull();
    expect(view.status).toBe(200);
    expect(view.data).toEqual(BOB_GROUPS);
  });

  it("does not let an older 403/404 response evict a newer 200 payload from the read cache", async () => {
    const pending: Array<(resp: ReturnType<typeof jsonResponse>) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise((resolve) => { pending.push(resolve); })));
    const client: Client = await import("../client");

    // Mount useApiData (generation 1), then run a newer forced read (generation 2) that succeeds first.
    renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    const newer = client.apiCached<typeof ALICE_GROUP_DETAIL>("/api/groups/13", true);
    expect(pending).toHaveLength(2);

    pending[1](jsonResponse(ALICE_GROUP_DETAIL, 200));
    await expect(newer).resolves.toEqual(ALICE_GROUP_DETAIL);
    flushIdleCallbacks();

    pending[0](jsonResponse({ error: "Forbidden" }, 403));
    await flushMicrotasks();

    expect(client.cacheGet("/api/groups/13")).toEqual(ALICE_GROUP_DETAIL);
    expect(readStoredCache()?.entries.map(([path]) => path)).toEqual(["/api/groups/13"]);
  });
});

describe("useApiData 403/404 stale cache protection", () => {
  it.each([
    [403, "You are not a member of this group"],
    [404, "Group not found"],
  ])("drops stale cached data and shows the error on HTTP %i", async (status, errorMessage) => {
    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    store.set(READ_CACHE_KEY, JSON.stringify({
      owner: BOB_OWNER,
      build: BUILD_ID,
      entries: [["/api/groups/13", ALICE_GROUP_DETAIL, Date.now()]],
    }));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: errorMessage }, status)));
    const client: Client = await import("../client");

    renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    await flushMicrotasks();

    const view = renderHook(() => client.useApiData<typeof ALICE_GROUP_DETAIL>("/api/groups/13", 0, { sync: false }));
    expect(view.settled).toBe(true);
    expect(view.data).toBeNull();
    expect(view.status).toBe(status);
    expect(view.error).toBe(errorMessage);
    expect(client.cacheGet("/api/groups/13")).toBeNull();
    expect(JSON.stringify(readStoredCache())).not.toContain("/api/groups/13");
  });

  it("still falls back to stale cached data on a transient HTTP 500", async () => {
    doc.cookie = `sw_cache_owner=${BOB_OWNER}`;
    store.set(READ_CACHE_KEY, JSON.stringify({
      owner: BOB_OWNER,
      build: BUILD_ID,
      entries: [["/api/groups/24", BOB_GROUPS, Date.now()]],
    }));
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "Database unavailable" }, 500)));
    const client: Client = await import("../client");

    renderHook(() => client.useApiData<typeof BOB_GROUPS>("/api/groups/24", 0, { sync: false }));
    await flushMicrotasks();

    const view = renderHook(() => client.useApiData<typeof BOB_GROUPS>("/api/groups/24", 0, { sync: false }));
    expect(view.settled).toBe(true);
    expect(view.data).toEqual(BOB_GROUPS);
    expect(view.error).toBeNull();
    expect(view.status).toBe(500);
  });

  it("preserves the server error message for HTTP 401 on /login", async () => {
    loc.pathname = "/login";
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "Invalid username or password" }, 401)));
    const client: Client = await import("../client");

    await expect(client.api("/api/auth/login", { body: { username: "bob", password: "wrong" } }))
      .rejects.toMatchObject({ status: 401, message: "Invalid username or password" });
    expect(loc.href).toBe("");
  });
});
