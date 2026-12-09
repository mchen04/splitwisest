import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  index: 0,
  values: [] as unknown[],
  presets: [] as unknown[],
  setters: [] as Array<ReturnType<typeof vi.fn>>,
}));

vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values)) {
      hooks.values[index] = index in hooks.presets
        ? hooks.presets[index]
        : typeof initial === "function" ? (initial as () => unknown)() : initial;
    }
    if (!hooks.setters[index]) {
      hooks.setters[index] = vi.fn((next: unknown) => {
        hooks.values[index] = typeof next === "function"
          ? (next as (value: unknown) => unknown)(hooks.values[index])
          : next;
      });
    }
    return [hooks.values[index], hooks.setters[index]];
  },
}));

const { api } = vi.hoisted(() => ({ api: vi.fn() }));

vi.mock("@/lib/client", () => ({
  api,
  fmtTime: () => "",
  useMe: () => null,
  useSync: () => {},
}));

vi.mock("@/lib/push-client", () => ({
  devicePushStatus: vi.fn(async () => ({ status: "off", id: null })),
  disablePush: vi.fn(),
  enablePush: vi.fn(),
}));

const { NotificationSettingsCard } = await import("@/components/notification-settings");

const settings = {
  preferences: {
    pushEnabled: true,
    categories: {
      expenses: true,
      settlements: true,
      comments: true,
      messages: true,
      reminders: true,
      groups: true,
      friends: true,
    },
  },
  devices: [{ id: 4, label: "Phone", updatedAt: "2026-10-01T00:00:00Z" }],
  publicKey: null,
};

const patched = {
  ...settings,
  preferences: { ...settings.preferences, pushEnabled: false },
};

type Element = { props?: Record<string, unknown> };

function findElement(node: unknown, predicate: (element: Element) => boolean): Element | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const element = node as Element;
  if (element.props && predicate(element)) return element;
  return findElement(element.props?.children, predicate);
}

beforeEach(() => {
  hooks.index = 0;
  hooks.values = [];
  hooks.setters = [];
  hooks.presets = [settings, { status: "on", id: 4 }, null, "", false, null, false];
  api.mockReset();
  api.mockResolvedValue(patched);
});

describe("notification preference switch", () => {
  it("applies the PATCH response without a follow-up GET", async () => {
    const tree = NotificationSettingsCard();
    const toggle = findElement(tree, (element) => element.props?.labelledBy === "push-all-devices");
    expect(toggle).not.toBeNull();

    await (toggle!.props!.onChange as (checked: boolean) => void)(false);

    await vi.waitFor(() => expect(hooks.setters[0]).toHaveBeenCalledWith(patched));
    expect(hooks.setters[0]).toHaveBeenCalledTimes(1);
    expect(api.mock.calls).toEqual([
      ["/api/notification-settings", { method: "PATCH", body: { pushEnabled: false } }],
    ]);
    expect(hooks.setters[3]).toHaveBeenCalledWith("Preferences saved.");
  });

  it("shows the queued test notice without reloading settings", async () => {
    hooks.presets = [settings, { status: "on", id: 4 }, null, "", false, null, true];
    api.mockResolvedValueOnce({ id: 7 });
    const tree = NotificationSettingsCard();
    const send = findElement(tree, (element) => element.props?.children === "Send test");
    expect(send).not.toBeNull();

    await (send!.props!.onClick as () => void)();

    await vi.waitFor(() => expect(hooks.setters[3]).toHaveBeenCalledWith(
      "Test queued. Confirm it appears on this device, then tap it.",
    ));
    expect(hooks.setters[5]).toHaveBeenCalledWith(7);
    expect(api.mock.calls).toEqual([
      ["/api/push/test", { body: { subscriptionId: 4, delaySeconds: 0 } }],
    ]);
  });
});
