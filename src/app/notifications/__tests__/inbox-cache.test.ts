import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  index: 0,
  effectIndex: 0,
  values: [] as unknown[],
  setters: [] as Array<ReturnType<typeof vi.fn>>,
  deps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<() => void>,
  syncHandler: null as null | ((current: { notificationCursor: number; unread?: { notifications: number } }, previous: { notificationCursor: number; unread?: { notifications: number } }) => void),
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
  useRef: (current: unknown) => ({ current }),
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

const { api, apiCached } = vi.hoisted(() => ({ api: vi.fn(), apiCached: vi.fn() }));

vi.mock("@/lib/client", () => ({
  api,
  apiCached,
  fmtTime: () => "",
  useSync: (handler: typeof hooks.syncHandler) => { hooks.syncHandler = handler; },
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

beforeEach(() => {
  for (const cleanup of hooks.cleanups.splice(0).reverse()) cleanup();
  hooks.index = 0;
  hooks.effectIndex = 0;
  hooks.values = [];
  hooks.setters = [];
  hooks.deps = [];
  hooks.syncHandler = null;
  api.mockReset();
  apiCached.mockReset();
  apiCached.mockResolvedValue(INBOX);
  api.mockResolvedValue(INBOX);
});

describe("useInbox", () => {
  it("shares the click-warmed cached read on initial load", async () => {
    render();
    await vi.waitFor(() => expect(apiCached).toHaveBeenCalledWith(PATH));
    expect(api).not.toHaveBeenCalled();
    expect(render().data).toEqual(INBOX);
  });

  it("bypasses the cache after reload so the inbox stays fresh", async () => {
    const fresh = { notifications: [], unreadCount: 3, nextBefore: null };
    api.mockResolvedValue(fresh);
    const initial = render();
    await vi.waitFor(() => expect(apiCached).toHaveBeenCalledWith(PATH));

    initial.reload();
    render();
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(PATH));
    expect(apiCached).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(render().data).toEqual(fresh));
  });

  it("bypasses the cache when sync updates request a reload", async () => {
    render();
    await vi.waitFor(() => expect(apiCached).toHaveBeenCalledWith(PATH));

    hooks.syncHandler?.({ notificationCursor: 2, unread: { notifications: 1 } }, { notificationCursor: 1, unread: { notifications: 0 } });
    render();
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith(PATH));
    expect(apiCached).toHaveBeenCalledTimes(1);
  });
});
