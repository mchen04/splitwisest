import { afterEach, describe, expect, it, vi } from "vitest";
import { fmtDate } from "../client";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("fmtDate", () => {
  it("renders a stored calendar date as that date west of UTC", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(fmtDate("2026-11-20")).toBe("Nov 20, 2026");
  });
});
