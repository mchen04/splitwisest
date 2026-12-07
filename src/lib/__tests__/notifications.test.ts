import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ sql: Object.assign(vi.fn(), { transaction: vi.fn() }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

vi.mock("../db", () => ({ sql: () => Promise.resolve([]) }));
const { mapNotification } = await import("../notifications");

const storedBody = "Alex paid Maya $6.00 (recorded offline) · Eaters";

function row(over: Record<string, unknown> = {}) {
  return {
    id: "28",
    category: "settlements",
    type: "settlement.recorded",
    title: "Payment recorded",
    body: storedBody,
    href: "/groups/1?tab=balances",
    created_at: "2026-12-06T00:00:00.000Z",
    read_at: null,
    actor_id: "2",
    actor_name: "Maya",
    payer_id: "1",
    payer_name: "Alex",
    recipient_id: "2",
    recipient_name: "Maya",
    activity_summary: "Alex paid Maya $6.00 (recorded offline)",
    activity_data: { payerId: 1, recipientId: 2 },
    activity_group_name: "Eaters",
    ...over,
  };
}

describe("mapNotification settlement wording", () => {
  it("tells the payer they paid when the recipient recorded it", () => {
    const item = mapNotification(row(), 1);
    expect(item.body).toBe("Maya recorded that you paid Maya $6.00 offline · Eaters");
  });

  it("tells the recipient the payer paid them", () => {
    const item = mapNotification(row({ actor_id: "1", actor_name: "Alex" }), 2);
    expect(item.body).toBe("Alex recorded that Alex paid you $6.00 offline · Eaters");
  });

  it("names both parties for a duplicate-name third-party viewer", () => {
    const item = mapNotification(row(), 99);
    expect(item.body).toBe("Maya recorded that Alex paid Maya $6.00 offline · Eaters");
    expect(item.body).not.toMatch(/\byou\b|\byour\b/i);
  });

  it("falls back to the stored body when structured ids are absent", () => {
    const item = mapNotification(row({ payer_id: null, recipient_id: null }), 1);
    expect(item.body).toBe(storedBody);
  });

  it("keeps the stored body when no viewer is supplied", () => {
    const item = mapNotification(row());
    expect(item.body).toBe(storedBody);
  });

  it("leaves other notification types unchanged", () => {
    const item = mapNotification(row({ type: "expense.added" }), 1);
    expect(item.body).toBe(storedBody);
  });

  it("adds the group scope to a settle-up reminder", () => {
    const item = mapNotification({
      id: "31",
      category: "reminders",
      type: "nudge.received",
      title: "Settle-up reminder",
      body: "Maya sent a settle-up reminder.",
      href: "/balances",
      created_at: "2026-12-06T00:00:00.000Z",
      read_at: null,
      notification_group_name: "Eaters",
    }, 2);
    expect(item.body).toBe("Maya sent a settle-up reminder. · Eaters");
  });

  it("keeps a settle-up reminder unchanged without a group scope", () => {
    const item = mapNotification({
      id: "32",
      category: "reminders",
      type: "nudge.received",
      title: "Settle-up reminder",
      body: "Maya sent a settle-up reminder.",
      href: "/balances",
      created_at: "2026-12-06T00:00:00.000Z",
      read_at: null,
      notification_group_name: null,
    }, 2);
    expect(item.body).toBe("Maya sent a settle-up reminder.");
  });
});
