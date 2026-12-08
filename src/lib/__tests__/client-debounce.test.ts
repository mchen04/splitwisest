import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    pending: [] as { effect: () => void | (() => void); deps: unknown[] | undefined }[],
    committed: [] as { deps: unknown[] | undefined; cleanup?: () => void }[],
    writes: 0,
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
      runtime.writes += 1;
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
let client: Client;
let fetches: string[];
let pending: Array<{ path: string; resolve: (body: unknown) => void }>;

function renderHook<T>(hook: () => T): T {
  runtime.index = 0;
  runtime.pending = [];
  const result = hook();
  const previous = runtime.committed;
  const next: CommittedEffect[] = [];
  runtime.pending.forEach((entry: PendingEffect, index: number) => {
    const old = previous[index];
    if (old && runtime.sameDeps(old.deps, entry.deps)) {
      next.push(old);
      return;
    }
    old?.cleanup?.();
    const cleanup = entry.effect();
    next.push({ deps: entry.deps, cleanup: typeof cleanup === "function" ? cleanup : undefined });
  });
  for (let index = runtime.pending.length; index < previous.length; index += 1) previous[index].cleanup?.();
  runtime.committed = next;
  return result;
}

function unmount() {
  for (const entry of [...runtime.committed].reverse()) entry.cleanup?.();
  runtime.committed = [];
  runtime.slots = [];
}

function respond(path: string, body: unknown) {
  const index = pending.findIndex((request) => request.path === path);
  if (index < 0) throw new Error(`No pending request for ${path}`);
  const [request] = pending.splice(index, 1);
  request.resolve(body);
}

async function flush() {
  for (let step = 0; step < 5; step += 1) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  runtime.index = 0;
  runtime.slots = [];
  runtime.pending = [];
  runtime.committed = [];
  runtime.writes = 0;
  fetches = [];
  pending = [];
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false, cookie: "" }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
  vi.stubGlobal("location", { pathname: "/expenses", href: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    fetches.push(path);
    return new Promise((resolve) => {
      pending.push({
        path,
        resolve: (body: unknown) => resolve({ ok: true, status: 200, json: async () => body }),
      });
    });
  }));
  client = await import("../client");
});

afterEach(() => {
  unmount();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useApiData leading and trailing debounce", () => {
  it("fires the first debounced query immediately", async () => {
    renderHook(() => client.useApiData("/api/expenses?q=a", 250, { sync: false }));
    expect(fetches).toEqual(["/api/expenses?q=a"]);
    respond("/api/expenses?q=a", { expenses: [], hasMore: false });
    await flush();
  });

  it("fires immediately again after an idle gap longer than the debounce window", async () => {
    renderHook(() => client.useApiData("/api/expenses?q=a", 250, { sync: false }));
    respond("/api/expenses?q=a", { expenses: [], hasMore: false });
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    renderHook(() => client.useApiData("/api/expenses?q=ab", 250, { sync: false }));
    expect(fetches).toEqual(["/api/expenses?q=a", "/api/expenses?q=ab"]);
    respond("/api/expenses?q=ab", { expenses: [], hasMore: false });
    await flush();
  });

  it("coalesces a rapid burst into one leading and one trailing request", async () => {
    renderHook(() => client.useApiData("/api/expenses?q=a", 250, { sync: false }));
    respond("/api/expenses?q=a", { expenses: [], hasMore: false });
    await flush();
    await vi.advanceTimersByTimeAsync(30);
    renderHook(() => client.useApiData("/api/expenses?q=ab", 250, { sync: false }));
    await vi.advanceTimersByTimeAsync(30);
    renderHook(() => client.useApiData("/api/expenses?q=abc", 250, { sync: false }));
    await vi.advanceTimersByTimeAsync(30);
    renderHook(() => client.useApiData("/api/expenses?q=abcd", 250, { sync: false }));
    expect(fetches).toEqual(["/api/expenses?q=a"]);
    await vi.advanceTimersByTimeAsync(159);
    expect(fetches).toEqual(["/api/expenses?q=a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetches).toEqual(["/api/expenses?q=a", "/api/expenses?q=abcd"]);
    respond("/api/expenses?q=abcd", { expenses: [], hasMore: false });
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetches).toHaveLength(2);
  });

  it("fires immediately when the debounce is cleared", async () => {
    renderHook(() => client.useApiData("/api/expenses?q=a", 250, { sync: false }));
    respond("/api/expenses?q=a", { expenses: [], hasMore: false });
    await flush();
    await vi.advanceTimersByTimeAsync(20);
    renderHook(() => client.useApiData("/api/expenses?limit=50", 0, { sync: false }));
    expect(fetches).toEqual(["/api/expenses?q=a", "/api/expenses?limit=50"]);
    respond("/api/expenses?limit=50", { expenses: [], hasMore: false });
    await flush();
  });
});

describe("useApiData stale result protection", () => {
  it("discards an older slower response that resolves after a newer query", async () => {
    let view = renderHook(() => client.useApiData<{ from: string }>("/api/expenses?q=old", 0, { sync: false }));
    view = renderHook(() => client.useApiData<{ from: string }>("/api/expenses?q=new", 0, { sync: false }));
    expect(fetches).toEqual(["/api/expenses?q=old", "/api/expenses?q=new"]);
    respond("/api/expenses?q=new", { from: "new" });
    await flush();
    respond("/api/expenses?q=old", { from: "old" });
    await flush();
    view = renderHook(() => client.useApiData<{ from: string }>("/api/expenses?q=new", 0, { sync: false }));
    expect(view.data).toEqual({ from: "new" });
    expect(fetches).toHaveLength(2);
  });
});

describe("patchReadCache", () => {
  it("updates the cached payload and notifies mounted readers", async () => {
    type Friends = { friends: { id: number }[]; myInviteCode: string };
    const path = "/api/friends";
    renderHook(() => client.useApiData<Friends>(path, 0, { sync: false }));
    respond(path, { friends: [{ id: 1 }, { id: 2 }], myInviteCode: "ABC" });
    await flush();
    let view = renderHook(() => client.useApiData<Friends>(path, 0, { sync: false }));
    expect(view.data?.friends).toEqual([{ id: 1 }, { id: 2 }]);
    const writesBefore = runtime.writes;
    client.patchReadCache<Friends>(path, (current) => ({
      ...current,
      friends: current.friends.filter((friend) => friend.id !== 1),
    }));
    expect(runtime.writes).toBeGreaterThan(writesBefore);
    expect(client.cacheGet<Friends>(path)).toEqual({ friends: [{ id: 2 }], myInviteCode: "ABC" });
    view = renderHook(() => client.useApiData<Friends>(path, 0, { sync: false }));
    expect(view.data?.friends).toEqual([{ id: 2 }]);
  });

  it("does nothing when the path is not cached", () => {
    expect(() => client.patchReadCache("/api/friends", () => ({ friends: [] }))).not.toThrow();
    expect(client.cacheGet("/api/friends")).toBeNull();
  });
});
