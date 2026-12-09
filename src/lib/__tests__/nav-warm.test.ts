import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiCached, warmEphemeralRead } = vi.hoisted(() => ({
  apiCached: vi.fn<(path: string) => Promise<unknown>>(() => Promise.resolve({})),
  warmEphemeralRead: vi.fn<(path: string) => Promise<unknown>>(() => Promise.resolve({})),
}));

vi.mock("../client", () => ({ apiCached, warmEphemeralRead }));

import { navWarmPaths, warmNavOnClick } from "../nav-warm";

const PLAIN_CLICK = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, button: 0 };
const NOTIFICATIONS_PATH = "/api/notifications?unread=0";

const ROUTES: Array<[string, string[]]> = [
  ["/expenses", ["/api/expenses?limit=50"]],
  ["/activity", ["/api/activity?limit=50"]],
  ["/chat", ["/api/conversations"]],
  ["/notifications", [NOTIFICATIONS_PATH]],
  ["/groups", ["/api/groups"]],
  ["/balances", ["/api/friends"]],
  ["/groups/42", ["/api/groups/42", "/api/groups/42/expenses?limit=50"]],
];

const CACHED_ROUTES = ROUTES.filter(([href]) => href !== "/notifications");

beforeEach(() => {
  apiCached.mockClear();
  warmEphemeralRead.mockClear();
});

describe("navWarmPaths", () => {
  it.each(ROUTES)("maps %s to its default read paths", (href, paths) => {
    expect(navWarmPaths(href)).toEqual(paths);
  });

  it("ignores query strings and hashes", () => {
    expect(navWarmPaths("/groups/7?add=1")).toEqual(["/api/groups/7", "/api/groups/7/expenses?limit=50"]);
    expect(navWarmPaths("/expenses#top")).toEqual(["/api/expenses?limit=50"]);
  });

  it("has no paths for routes without a warm target", () => {
    expect(navWarmPaths("/")).toEqual([]);
    expect(navWarmPaths("/settings")).toEqual([]);
  });
});

describe("warmNavOnClick", () => {
  it.each(CACHED_ROUTES)("warms %s through the shared read cache", (href, paths) => {
    warmNavOnClick(PLAIN_CLICK, href);
    expect(apiCached.mock.calls.map(([path]) => path)).toEqual(paths);
    expect(warmEphemeralRead).not.toHaveBeenCalled();
  });

  it("warms notifications through the ephemeral handoff", () => {
    warmNavOnClick(PLAIN_CLICK, "/notifications");
    expect(warmEphemeralRead).toHaveBeenCalledWith(NOTIFICATIONS_PATH);
    expect(apiCached).not.toHaveBeenCalled();
  });

  it.each(["metaKey", "ctrlKey", "shiftKey", "altKey"] as const)(
    "does not warm when %s is held",
    (key) => {
      warmNavOnClick({ ...PLAIN_CLICK, [key]: true }, "/groups/42");
      expect(apiCached).not.toHaveBeenCalled();
      expect(warmEphemeralRead).not.toHaveBeenCalled();
    },
  );

  it("does not warm for a non-primary button", () => {
    warmNavOnClick({ ...PLAIN_CLICK, button: 1 }, "/expenses");
    warmNavOnClick({ ...PLAIN_CLICK, button: 2 }, "/notifications");
    expect(apiCached).not.toHaveBeenCalled();
    expect(warmEphemeralRead).not.toHaveBeenCalled();
  });
});
