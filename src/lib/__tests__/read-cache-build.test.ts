import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "splitwisest.read-cache.v1";
const PATH = "/api/groups/1";
const OLD_DETAIL = {
  group: { id: 1, name: "Old group", currency: "USD" },
  members: [{ id: 1, displayName: "Ann" }],
  balances: [],
  suggestions: [],
};
const DRAFT_KEY = "splitwisest.draft.1.expense:new";
const PUSH_KEY = "splitwisest.push-device";

let store: Map<string, string>;

beforeEach(() => {
  vi.resetModules();
  process.env.NEXT_PUBLIC_BUILD_ID = "build-b";
  store = new Map();
  vi.stubGlobal("window", {});
  vi.stubGlobal("document", { cookie: "sw_cache_owner=u1" });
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
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_BUILD_ID;
});

function seed(payload: unknown) {
  store.set(KEY, JSON.stringify(payload));
}

describe("persisted read cache build identity", () => {
  it("discards the old v1 payload that has no build identity", async () => {
    seed({ owner: "u1", entries: [[PATH, OLD_DETAIL, Date.now()]] });
    const client = await import("../client");

    client.hydrateReadCache();

    expect(client.cacheGet(PATH)).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });

  it("serves a same-build payload", async () => {
    seed({ owner: "u1", build: "build-b", entries: [[PATH, OLD_DETAIL, Date.now()]] });
    const client = await import("../client");

    client.hydrateReadCache();

    expect(client.cacheGet(PATH)).toEqual(OLD_DETAIL);
  });

  it("discards another account's same-build payload", async () => {
    seed({ owner: "u2", build: "build-b", entries: [[PATH, OLD_DETAIL, Date.now()]] });
    const client = await import("../client");

    client.hydrateReadCache();

    expect(client.cacheGet(PATH)).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });

  it("leaves drafts and push-device storage untouched", async () => {
    seed({ owner: "u1", entries: [[PATH, OLD_DETAIL, Date.now()]] });
    store.set(DRAFT_KEY, JSON.stringify({ value: "half typed", savedAt: Date.now() }));
    store.set(PUSH_KEY, JSON.stringify({ userId: 1, id: 9 }));
    const client = await import("../client");

    client.hydrateReadCache();

    expect(store.has(DRAFT_KEY)).toBe(true);
    expect(store.has(PUSH_KEY)).toBe(true);
  });

  it("writes the build identity so the next launch can read its own cache", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(OLD_DETAIL), {
      status: 200, headers: { "content-type": "application/json" },
    })));
    const client = await import("../client");

    await client.apiCached(PATH);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(JSON.parse(store.get(KEY) ?? "null")).toMatchObject({ owner: "u1", build: "build-b" });
    vi.resetModules();
    const next = await import("../client");
    expect(next.cacheGet(PATH)).toEqual(OLD_DETAIL);
  });
});

const NOTIFICATIONS_PATH = "/api/notifications?unread=0";
const INBOX = { notifications: [], unreadCount: 1, nextBefore: null };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("notification reads stay out of the persistent read cache", () => {
  it("ignores a persisted notification payload", async () => {
    seed({
      owner: "u1",
      build: "build-b",
      entries: [[NOTIFICATIONS_PATH, INBOX, Date.now()], [PATH, OLD_DETAIL, Date.now()]],
    });
    const client = await import("../client");

    client.hydrateReadCache();

    expect(client.cacheGet(NOTIFICATIONS_PATH)).toBeNull();
    expect(client.cacheGet(PATH)).toEqual(OLD_DETAIL);
  });

  it("never persists a notification read", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) =>
      jsonResponse(input === NOTIFICATIONS_PATH ? INBOX : OLD_DETAIL)));
    const client = await import("../client");

    await client.warmEphemeralRead(NOTIFICATIONS_PATH);
    await client.apiCached(PATH);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const stored = JSON.parse(store.get(KEY) ?? "null") as { entries: [string, unknown, number][] };
    expect(stored.entries.some(([path]) => path.startsWith("/api/notifications"))).toBe(false);
    expect(stored.entries.some(([path]) => path === PATH)).toBe(true);
    expect(client.cacheGet(NOTIFICATIONS_PATH)).toBeNull();
  });
});

describe("ephemeral warm reads", () => {
  it("hands off one click-started request exactly once and fetches fresh afterwards", async () => {
    const fetchMock = vi.fn(async (input: string) =>
      jsonResponse(input === NOTIFICATIONS_PATH ? INBOX : {}));
    vi.stubGlobal("fetch", fetchMock);
    const client = await import("../client");

    const warm = client.warmEphemeralRead(NOTIFICATIONS_PATH);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(NOTIFICATIONS_PATH);

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBe(warm);
    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
    await expect(warm).resolves.toEqual(INBOX);

    await expect(client.api(NOTIFICATIONS_PATH)).resolves.toEqual(INBOX);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(client.cacheGet(NOTIFICATIONS_PATH)).toBeNull();
    expect(store.has(KEY)).toBe(false);
  });

  it("drops a rejected warm read so it cannot poison the next load", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "Request failed" }, 500)));
    const client = await import("../client");

    const warm = client.warmEphemeralRead(NOTIFICATIONS_PATH);
    await expect(warm).rejects.toThrow("Request failed");

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
  });

  it("expires a warm read after five seconds", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(INBOX)));
    const client = await import("../client");
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);

    const warm = client.warmEphemeralRead(NOTIFICATIONS_PATH);
    now += 5001;
    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
    await expect(warm).resolves.toEqual(INBOX);
    clock.mockRestore();
  });

  it("drops a warm read when the cache owner cookie changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(INBOX)));
    const client = await import("../client");

    client.warmEphemeralRead(NOTIFICATIONS_PATH);
    (document as { cookie: string }).cookie = "sw_cache_owner=u2";

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
  });

  it("clears warm reads on a non-GET mutation", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) =>
      jsonResponse(init?.method === "GET" ? INBOX : { ok: true })));
    const client = await import("../client");

    client.warmEphemeralRead(NOTIFICATIONS_PATH);
    await client.api("/api/groups/1", { method: "POST", body: {} });

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
  });

  it("clears warm reads on logout", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: string, init?: RequestInit) =>
      jsonResponse(init?.method === "GET" ? INBOX : {})));
    const client = await import("../client");

    client.warmEphemeralRead(NOTIFICATIONS_PATH);
    await client.api("/api/auth/logout", { method: "POST" });

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
  });

  it("clears warm reads on a 401", async () => {
    vi.stubGlobal("location", { pathname: "/notifications", href: "" });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonResponse(INBOX))
      .mockResolvedValueOnce(jsonResponse({ error: "Request failed" }, 401)));
    const client = await import("../client");

    client.warmEphemeralRead(NOTIFICATIONS_PATH);
    await expect(client.api(NOTIFICATIONS_PATH)).rejects.toThrow("Not authenticated");

    expect(client.takeEphemeralRead(NOTIFICATIONS_PATH)).toBeNull();
  });
});
