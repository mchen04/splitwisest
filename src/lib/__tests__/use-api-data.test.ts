import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ cleanups: [] as (() => void)[], updates: vi.fn() }));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useLayoutEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) hooks.cleanups.push(cleanup);
  },
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [typeof initial === "function" ? (initial as () => unknown)() : initial, hooks.updates],
}));

type Client = typeof import("../client");
let client: Client;
let fetches: string[];

function response(body: unknown, status = 200) {
  return { ok: status < 400, status, json: async () => body };
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(0);
  hooks.cleanups = [];
  hooks.updates.mockClear();
  fetches = [];
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false, cookie: "" }));
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval }));
  vi.stubGlobal("location", { pathname: "/chat", href: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    fetches.push(path);
    return response({ path });
  }));
  client = await import("../client");
});

afterEach(async () => {
  for (const cleanup of hooks.cleanups.reverse()) cleanup();
  await vi.advanceTimersByTimeAsync(0);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useApiData initial fetch", () => {
  it("fetches synchronously without a timer when debounceMs is 0", () => {
    client.useApiData("/api/dm/2/messages", 0, { sync: false });
    expect(fetches).toEqual(["/api/dm/2/messages"]);
  });

  it("waits for the debounce timer when debounceMs is positive", async () => {
    client.useApiData("/api/dm/3/messages", 50, { sync: false });
    expect(fetches).toEqual([]);
    await vi.advanceTimersByTimeAsync(49);
    expect(fetches).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetches).toEqual(["/api/dm/3/messages"]);
  });
});

describe("apiCached deduplication with useApiData", () => {
  it("shares one in-flight request between a click-time prime and the hook", async () => {
    const primed = client.apiCached("/api/groups/1/messages");
    client.useApiData("/api/groups/1/messages", 0, { sync: false });
    expect(fetches).toEqual(["/api/groups/1/messages"]);
    await primed;
    expect(fetches).toEqual(["/api/groups/1/messages"]);
  });
});
