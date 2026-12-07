import { describe, expect, it } from "vitest";
import {
  activityMatchesId,
  findNudgeNotificationId,
  friendRequestMatchesId,
  notificationMatchesNudgeHint,
  notificationMatchesNudge,
  parseRecordQuery,
  positiveRecordId,
  rowMatchesId,
} from "../ai-chat/record-targets";

describe("record query targets", () => {
  it("reads the nudge, activity and friend request ids", () => {
    expect(parseRecordQuery(new URLSearchParams("nudge=9"))).toEqual({
      nudgeId: 9,
      activityId: null,
      friendRequestId: null,
    });
    expect(parseRecordQuery(new URLSearchParams("activity=12"))).toEqual({
      nudgeId: null,
      activityId: 12,
      friendRequestId: null,
    });
    expect(parseRecordQuery(new URLSearchParams("friendRequest=4"))).toEqual({
      nudgeId: null,
      activityId: null,
      friendRequestId: 4,
    });
  });

  it("ignores missing and invalid ids", () => {
    expect(positiveRecordId(null)).toBeNull();
    expect(positiveRecordId("0")).toBeNull();
    expect(positiveRecordId("-1")).toBeNull();
    expect(positiveRecordId("abc")).toBeNull();
    expect(parseRecordQuery(new URLSearchParams("nudge=0&activity=abc&friendRequest="))).toEqual({
      nudgeId: null,
      activityId: null,
      friendRequestId: null,
    });
  });
});

describe("record row selection", () => {
  it("selects a nudge notification by its nudge id or linked href", () => {
    expect(notificationMatchesNudge({ id: 2, nudgeId: 9 }, 9)).toBe(true);
    expect(notificationMatchesNudge({ id: 2, recordId: 9, recordKind: "nudge" }, 9)).toBe(true);
    expect(notificationMatchesNudge({ id: 2, href: "/notifications?nudge=9" }, 9)).toBe(true);
    expect(notificationMatchesNudge({ id: 2, href: "/balances" }, 9)).toBe(false);
    expect(notificationMatchesNudge({ id: 9 }, 9)).toBe(false);
  });

  it("selects the activity and friend request rows with the matching id", () => {
    expect(rowMatchesId({ id: 12 }, 12)).toBe(true);
    expect(rowMatchesId({ id: 12 }, 13)).toBe(false);
    expect(rowMatchesId({ id: 12 }, null)).toBe(false);
    expect(activityMatchesId({ id: 12 }, 12)).toBe(true);
    expect(friendRequestMatchesId({ id: 4 }, 4)).toBe(true);
  });

  it("falls back to the reminder notification that matches a nudge", () => {
    const hint = { fromName: "Ada", createdAt: "2026-12-01T10:00:00.000Z" };
    expect(notificationMatchesNudgeHint({
      category: "reminders",
      body: "Ada sent a settle-up reminder.",
      createdAt: "2026-12-01T10:00:01.000Z",
    }, hint)).toBe(true);
    expect(notificationMatchesNudgeHint({
      category: "friends",
      body: "Ada sent a settle-up reminder.",
      createdAt: "2026-12-01T10:00:01.000Z",
    }, hint)).toBe(false);
    expect(notificationMatchesNudgeHint({
      category: "reminders",
      body: "Ben sent a settle-up reminder.",
      createdAt: "2026-12-01T10:00:01.000Z",
    }, hint)).toBe(false);
    expect(findNudgeNotificationId([
      { id: 3, category: "reminders", body: "Ada sent a settle-up reminder.", createdAt: "2026-12-01T10:00:01.000Z" },
      { id: 4, category: "reminders", body: "Ben sent a settle-up reminder.", createdAt: "2026-12-01T09:00:00.000Z" },
      { id: 5, category: "friends", body: "Ada sent a friend request.", createdAt: "2026-12-01T10:00:01.000Z" },
    ], hint)).toBe(3);
  });
});
