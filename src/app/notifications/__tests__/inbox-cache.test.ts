import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  index: 0,
  effectIndex: 0,
  values: [] as unknown[],
  setters: [] as Array<ReturnType<typeof vi.fn>>,
  deps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<() => void>,
  syncHandler: null as null | ((current: { notificationCursor: number; unread?: { notifications: number } }, previous: { notificationCursor: number; unread?: { notifications: number } }) => void),
  resetListeners: new Set<(event: { loggedOut: boolean }) => void>(),
}));

const depsChanged = (previous: unknown[] | undefined, next: unknown[] | undefined) =>
  !previous || !next || previous.length !== next.length || next.some((value, index) => !Object.is(value, previous[index]));

vi.mock("react", () => ({
  Suspense: ({ children }: { children: unknown }) => children,
  createElement: () => null,
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
    const index = hooks.effectIndex++;
    if (!depsChanged(hooks.deps[index], deps)) return;
    hooks.cleanups[index]?.();
    hooks.deps[index] = deps;
    const cleanup = effect();
    hooks.cleanups[index] = typeof cleanup === "function" ? cleanup : () => {};
  },
  useRef: (current: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = { current };
    return hooks.values[index] as { current: unknown };
  },
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    if (!hooks.setters[index]) {
      hooks.setters[index] = vi.fn((next: unknown) => {
        hooks.values[index] = typeof next === "function" ? (next as (value: unknown) => unknown)(hooks.values[index]) : next;
      });
    }
    return [hooks.values[index], hooks.setters[index]];
  },
}));

const { api, takeEphemeralRead } = vi.hoisted(() => ({ api: vi.fn(), takeEphemeralRead: vi.fn() }));

vi.mock("@/lib/client", () => ({
  api,
  takeEphemeralRead,
  fmtTime: () => "",
  useSync: (handler: typeof hooks.syncHandler) => { hooks.syncHandler = handler; },
  subscribeCacheReset: (listener: (event: { loggedOut: boolean }) => void) => {
    hooks.resetListeners.add(listener);
    return () => { hooks.resetListeners.delete(listener); };
  },
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));

vi.mock("lucide-react", () => ({
  Bell: () => null,
  Check: () => null,
  CheckCheck: () => null,
  ChevronRight: () => null,
  CircleDot: () => null,
  HandCoins: () => null,
  MessageSquare: () => null,
  Receipt: () => null,
  Settings: () => null,
  UserPlus: () => null,
  Users: () => null,
}));

vi.mock("@/components/shell", () => ({ AppShell: () => null }));
vi.mock("@/components/ui", () => ({
  Button: () => null,
  Card: () => null,
  EmptyState: () => null,
  ErrorNote: () => null,
  Segmented: () => null,
}));
vi.mock("@/components/ai-chat/record-targets", () => ({
  TARGET_ROW_CLASS: "",
  findNudgeNotificationId: () => null,
  notificationMatchesNudge: () => false,
  positiveRecordId: () => null,
}));

const page = await import("../page");

const PATH = "/api/notifications?unread=0";
const INBOX = { notifications: [], unreadCount: 1, nextBefore: null };

function render() {
  hooks.index = 0;
  hooks.effectIndex = 0;
  return page.useInbox(PATH);
}

function unmount() {
  for (const cleanup of hooks.cleanups.splice(0).reverse()) cleanup();
  hooks.index = 0;
  hooks.effectIndex = 0;
  hooks.values = [];
  hooks.setters = [];
  hooks.deps = [];
}

beforeEach(() => {
  unmount();
  hooks.syncHandler = null;
  hooks.resetListeners.clear();
  api.mockReset();
  takeEphemeralRead.mockReset();
  takeEphemeralRead.mockReturnValue(null);
  api.mockResolvedValue(INBOX);
});

afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe("useInbox", () => {
  it("consumes the click-warmed handoff without starting another request", async () => {
    takeEphemeralRead.mockReturnValue(Promise.resolve(INBOX));
    render();
    await vi.waitFor(() => expect(takeEphemeralRead).toHaveBeenCalledWith(PATH));
    expect(api).not.toHaveBeenCalled();
    expect(render().data).toEqual(INBOX);
  });

  it("starts its own request when the one-shot handoff was already consumed", async () => {
    render();
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    expect(api).toHaveBeenCalledWith(PATH);
    expect(takeEphemeralRead).toHaveBeenCalledWith(PATH);
    await vi.waitFor(() => expect(render().data).toEqual(INBOX));
  });

  it("bypasses the handoff after reload so the inbox stays fresh", async () => {
    const fresh = { notifications: [], unreadCount: 3, nextBefore: null };
    api.mockResolvedValue(fresh);
    takeEphemeralRead.mockReturnValue(Promise.resolve(INBOX));
    const initial = render();
    await vi.waitFor(() => expect(takeEphemeralRead).toHaveBeenCalledWith(PATH));

    initial.reload();
    render();
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(PATH));
    expect(takeEphemeralRead).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(render().data).toEqual(fresh));
  });

  it("bypasses the handoff when sync updates request a reload", async () => {
    takeEphemeralRead.mockReturnValue(Promise.resolve(INBOX));
    render();
    await vi.waitFor(() => expect(takeEphemeralRead).toHaveBeenCalledWith(PATH));

    hooks.syncHandler?.({ notificationCursor: 2, unread: { notifications: 1 } }, { notificationCursor: 1, unread: { notifications: 0 } });
    render();
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(PATH));
    expect(takeEphemeralRead).toHaveBeenCalledTimes(1);
  });

  it("clears prior notifications and reloads immediately on visible cache reset", async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const win = new EventTarget();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    try {
      const bobInbox = { notifications: [], unreadCount: 0, nextBefore: null };
      api.mockResolvedValueOnce(INBOX).mockResolvedValueOnce(bobInbox);
      render();
      await vi.waitFor(() => expect(render().data).toEqual(INBOX));

      for (const listener of hooks.resetListeners) listener({ loggedOut: false });
      expect(render().data).toBeNull();
      await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(render().data).toEqual(bobInbox));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("defers inbox reload on cache reset while hidden until the tab becomes visible", async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const win = new EventTarget();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    try {
      const bobInbox = { notifications: [], unreadCount: 0, nextBefore: null };
      api.mockResolvedValueOnce(INBOX).mockResolvedValueOnce(bobInbox);
      render();
      await vi.waitFor(() => expect(render().data).toEqual(INBOX));

      doc.hidden = true;
      for (const listener of hooks.resetListeners) listener({ loggedOut: false });
      expect(render().data).toBeNull();
      expect(api).toHaveBeenCalledTimes(1);

      doc.hidden = false;
      doc.dispatchEvent(new Event("visibilitychange"));
      render();
      await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(render().data).toEqual(bobInbox));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears notifications without refetching on logout cache reset", async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    const win = new EventTarget();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", win);
    try {
      render();
      await vi.waitFor(() => expect(render().data).toEqual(INBOX));

      for (const listener of hooks.resetListeners) listener({ loggedOut: true });
      expect(render().data).toBeNull();
      expect(api).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
