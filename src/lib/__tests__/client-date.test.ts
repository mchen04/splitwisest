import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fmtDate, localDateStr } from "../client";

const originalTz = process.env.TZ;

beforeAll(() => {
  process.env.TZ = "America/Los_Angeles";
});

afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe("localDateStr", () => {
  it("keeps the local date near midnight", () => {
    const lateEvening = new Date(2026, 7, 30, 23, 30);

    expect(localDateStr(lateEvening)).toBe("2026-08-30");
  });

  it("returns the Pacific calendar day for a late-Pacific evening instant", () => {
    const latePacific = new Date("2026-12-06T00:54:00Z");

    expect(localDateStr(latePacific)).toBe("2026-12-05");
  });
});

describe("fmtDate", () => {
  it("formats a plain calendar date as that day", () => {
    expect(fmtDate("2026-12-05")).toBe("Dec 5, 2026");
  });

  it("formats an ISO calendar date without shifting across timezones", () => {
    expect(fmtDate("2026-12-05T00:00:00.000Z")).toBe("Dec 5, 2026");
    expect(fmtDate("2026-12-05T23:30:00.000Z")).toBe("Dec 5, 2026");
  });
});
