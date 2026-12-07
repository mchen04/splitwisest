import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveThemePreference, subscribeToTheme, themeInitScript } from "../theme";

function runThemeInit({
  saved,
  prefersDark,
  storageThrows = false,
}: {
  saved?: string | null;
  prefersDark: boolean;
  storageThrows?: boolean;
}) {
  let applied: string | null = null;
  runInNewContext(themeInitScript, {
    localStorage: {
      getItem: () => {
        if (storageThrows) throw new Error("storage unavailable");
        return saved ?? null;
      },
    },
    matchMedia: () => ({ matches: prefersDark }),
    document: {
      documentElement: {
        setAttribute: (_name: string, value: string) => { applied = value; },
      },
    },
  });
  return applied;
}

describe("theme preference", () => {
  it("uses an explicit saved theme before the system preference", () => {
    expect(resolveThemePreference("light", true)).toBe("light");
    expect(runThemeInit({ saved: "dark", prefersDark: false })).toBe("dark");
  });

  it("uses the system preference on a first visit", () => {
    expect(resolveThemePreference(null, true)).toBe("dark");
    expect(runThemeInit({ prefersDark: true })).toBe("dark");
  });

  it("still applies the system theme when storage is unavailable", () => {
    expect(runThemeInit({ prefersDark: true, storageThrows: true })).toBe("dark");
  });

  it("ignores an invalid saved value", () => {
    expect(runThemeInit({ saved: "sepia", prefersDark: false })).toBe("light");
  });
});

class FakeMutationObserver {
  static last: FakeMutationObserver | null = null;
  callback: () => void;
  disconnected = false;
  target: unknown = null;
  constructor(callback: () => void) {
    this.callback = callback;
    FakeMutationObserver.last = this;
  }
  observe(target: unknown) { this.target = target; }
  disconnect() { this.disconnected = true; }
  trigger() { this.callback(); }
}

describe("theme attribute observation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeMutationObserver.last = null;
  });

  it("notifies subscribers when data-theme changes outside toggle", () => {
    let attribute: string | null = "light";
    const documentElement = {
      getAttribute: (name: string) => (name === "data-theme" ? attribute : null),
      setAttribute: (name: string, value: string) => { if (name === "data-theme") attribute = value; },
    };
    vi.stubGlobal("document", { documentElement });
    vi.stubGlobal("window", {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal("MutationObserver", FakeMutationObserver);

    const listener = vi.fn();
    const unsubscribe = subscribeToTheme(listener);

    expect(FakeMutationObserver.last?.target).toBe(documentElement);
    attribute = "dark";
    FakeMutationObserver.last?.trigger();
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    expect(FakeMutationObserver.last?.disconnected).toBe(true);
  });
});
