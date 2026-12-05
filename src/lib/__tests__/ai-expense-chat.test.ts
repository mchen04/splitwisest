import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn();
  Object.assign(sql, { transaction });
  return { sql, transaction };
});

vi.mock("../db", () => ({ sql: db.sql }));
vi.mock("../expenses", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../expenses")>();
  return {
    ...actual,
    validateExpenseActors: vi.fn(async () => new Set([1, 2])),
    validateExpenseShares: vi.fn(() => new Map([[1, 500], [2, 500]])),
  };
});
vi.mock("../fx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fx")>();
  return { ...actual, convert: vi.fn(async (cents: number) => ({ cents, rate: 1 })) };
});

import {
  appendMessage,
  assertAiChatAccess,
  assertConversationOwner,
  cancelDraft,
  confirmDraft,
  interpretConfirmResult,
  loadActiveDraft,
  loadAiChatContext,
  loadConversationMessages,
  loadRouterHistory,
  loadRouterWindow,
  parseDraftInput,
  requireAiChatGroup,
  updateDraft,
  WITHHELD_DEBT_BODY,
} from "../ai-expense-chat";
import type { AiDraftInput } from "../ai-expense-draft";

type Tx = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

function installTransaction(responses: unknown[][]) {
  const queue = [...responses];
  const recorded: string[] = [];
  const tx: Tx = (strings) => {
    recorded.push(strings.join("?"));
    return Promise.resolve(queue.shift() ?? []);
  };
  db.transaction.mockImplementation((fn: (inner: Tx) => Promise<unknown>[]) => Promise.all(fn(tx)));
  return recorded;
}

function baseDraft(overrides: Partial<AiDraftInput> = {}): AiDraftInput {
  return {
    title: "Dinner",
    amountCents: 1000,
    currency: "USD",
    date: "2026-12-04",
    payerId: 1,
    categoryId: null,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }],
    ...overrides,
  };
}

beforeEach(() => {
  db.sql.mockReset();
  db.transaction.mockReset();
});

describe("AI chat access control", () => {
  const allowed = {
    id: 7,
    name: "Eaters",
    currency: "USD",
    is_member: true,
    ai_expense_chat_enabled: true,
    is_active: true,
  };

  it("allows an active member of an enabled group", () => {
    expect(assertAiChatAccess(allowed)).toEqual({ id: 7, name: "Eaters", currency: "USD" });
  });

  it("rejects a missing group", () => {
    expect(() => assertAiChatAccess(undefined)).toThrow(/Group not found/);
  });

  it("rejects a non-member", () => {
    expect(() => assertAiChatAccess({ ...allowed, is_member: false })).toThrow(/not a member/);
  });

  it("rejects a revoked or deleted user", () => {
    expect(() => assertAiChatAccess({ ...allowed, is_active: false })).toThrow(/no longer active/);
  });

  it("rejects a group with AI chat disabled", () => {
    expect(() => assertAiChatAccess({ ...allowed, ai_expense_chat_enabled: false })).toThrow(/not enabled/);
  });

  it("re-checks the flag and membership in the database", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(requireAiChatGroup(7, 1)).rejects.toMatchObject({ status: 404 });
    db.sql.mockResolvedValueOnce([{ ...allowed, ai_expense_chat_enabled: false }]);
    await expect(requireAiChatGroup(7, 1)).rejects.toMatchObject({ status: 403 });
    db.sql.mockResolvedValueOnce([allowed]);
    expect(await requireAiChatGroup(7, 1)).toEqual({ id: 7, name: "Eaters", currency: "USD" });
  });
});

describe("private conversation scoping", () => {
  it("accepts only the owner's conversation", () => {
    expect(assertConversationOwner({ id: 4, group_id: 7, user_id: 1 }, 7, 1)).toBe(4);
  });

  it("hides another member's conversation as not found", () => {
    expect(() => assertConversationOwner({ id: 4, group_id: 7, user_id: 2 }, 7, 1))
      .toThrow(expect.objectContaining({ status: 404 }));
  });

  it("hides a conversation from another group", () => {
    expect(() => assertConversationOwner({ id: 4, group_id: 8, user_id: 1 }, 7, 1))
      .toThrow(expect.objectContaining({ status: 404 }));
  });

  it("loads only group members and the viewer's categories", async () => {
    db.sql
      .mockResolvedValueOnce([{ id: "1", display_name: "Ada", username: "ada" }])
      .mockResolvedValueOnce([{ id: "3", name: "Food", icon: "utensils" }]);
    const context = await loadAiChatContext(7, 1, "Eaters", "USD");
    expect(context.members).toEqual([{ id: 1, displayName: "Ada", username: "ada" }]);
    expect(context.categories).toEqual([{ id: 3, name: "Food", icon: "utensils" }]);
    expect(db.sql).toHaveBeenCalledTimes(2);
  });
});

describe("category validation", () => {
  it("drops a model-proposed category the user cannot access", () => {
    const draft = parseDraftInput({ ...baseDraft(), categoryId: 99 }, new Set([1, 2]), new Set([3]));
    expect(draft.categoryId).toBeNull();
  });

  it("keeps an allowed category", () => {
    const draft = parseDraftInput({ ...baseDraft(), categoryId: 3 }, new Set([1, 2]), new Set([3]));
    expect(draft.categoryId).toBe(3);
  });

  it("rejects an inaccessible category on an explicit edit", () => {
    expect(() =>
      parseDraftInput({ ...baseDraft(), categoryId: 99 }, new Set([1, 2]), new Set([3]), true)
    ).toThrow(/category/i);
  });
});

describe("revision-guarded confirm", () => {
  const requestId = "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d";

  it("confirms the current revision once and reports the new expense", async () => {
    const recorded = installTransaction([
      [],
      [{
        prior_state: "draft",
        revision_matches: true,
        existing_request_id: null,
        new_expense_id: "55",
        existing_expense_id: null,
      }],
    ]);
    const outcome = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: requestId,
      revision: "rev-1",
      draft: baseDraft(),
    });
    expect(outcome).toEqual({ ok: true, expenseId: 55, idempotent: false });
    const statement = recorded.join("\n");
    expect(statement).toContain("FOR UPDATE OF d");
    expect(statement).toContain("md5(d.draft_json::text)");
    expect(statement).toContain("WHERE t.state = 'draft' AND t.revision_matches");
    expect(statement).toContain("confirmed_expense_id = ne.id");
    expect(statement).toContain("INSERT INTO expense_shares");
  });

  it("rejects a stale revision while the draft is still editable", async () => {
    installTransaction([
      [],
      [{
        prior_state: "draft",
        revision_matches: false,
        existing_request_id: null,
        new_expense_id: null,
        existing_expense_id: null,
      }],
    ]);
    await expect(
      confirmDraft({
        groupId: 7,
        groupCurrency: "USD",
        user: { id: 1, displayName: "Ada" },
        conversationId: 4,
        draftId: 9,
        confirmRequestId: requestId,
        revision: "rev-1",
        draft: baseDraft(),
      })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed in another tab") });
  });

  it("returns the same expense when the same request retries", async () => {
    installTransaction([
      [],
      [{
        prior_state: "confirmed",
        revision_matches: false,
        existing_request_id: requestId,
        new_expense_id: null,
        existing_expense_id: "55",
      }],
    ]);
    const retry = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: requestId,
      revision: "rev-1",
      draft: baseDraft(),
    });
    expect(retry).toEqual({ ok: true, expenseId: 55, idempotent: true });
  });

  it("returns the same expense when a new request matches the confirmed revision", async () => {
    installTransaction([
      [],
      [{
        prior_state: "confirmed",
        revision_matches: true,
        existing_request_id: "8a0d6f6e-2f2e-4c8e-a9b1-1d2c3b4a5f60",
        new_expense_id: null,
        existing_expense_id: null,
      }],
    ]);
    const deletedExpense = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: requestId,
      revision: "rev-1",
      draft: baseDraft(),
    });
    expect(deletedExpense).toEqual({ ok: true, expenseId: null, idempotent: true });
  });

  it("rejects a stale preview after a newer revision was confirmed", async () => {
    installTransaction([
      [],
      [{
        prior_state: "confirmed",
        revision_matches: false,
        existing_request_id: "8a0d6f6e-2f2e-4c8e-a9b1-1d2c3b4a5f60",
        new_expense_id: null,
        existing_expense_id: "56",
      }],
    ]);
    await expect(
      confirmDraft({
        groupId: 7,
        groupCurrency: "USD",
        user: { id: 1, displayName: "Ada" },
        conversationId: 4,
        draftId: 9,
        confirmRequestId: requestId,
        revision: "rev-1",
        draft: baseDraft(),
      })
    ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("newer version") });
  });

  it("interprets every locked draft state", () => {
    const confirmed = {
      prior_state: "confirmed",
      revision_matches: true,
      existing_request_id: null,
      new_expense_id: null,
      existing_expense_id: 12,
    };
    expect(interpretConfirmResult({
      prior_state: "draft",
      revision_matches: true,
      existing_request_id: null,
      new_expense_id: 12,
      existing_expense_id: null,
    }, requestId))
      .toEqual({ ok: true, expenseId: 12, idempotent: false });
    expect(interpretConfirmResult(confirmed, requestId))
      .toEqual({ ok: true, expenseId: 12, idempotent: true });
    expect(() => interpretConfirmResult({
      prior_state: "draft",
      revision_matches: false,
      existing_request_id: null,
      new_expense_id: null,
      existing_expense_id: null,
    }, requestId))
      .toThrow(expect.objectContaining({ status: 409 }));
    expect(() => interpretConfirmResult({
      prior_state: "cancelled",
      revision_matches: false,
      existing_request_id: null,
      new_expense_id: null,
      existing_expense_id: null,
    }, requestId))
      .toThrow(expect.objectContaining({ status: 409 }));
    expect(() => interpretConfirmResult(undefined, requestId)).toThrow(expect.objectContaining({ status: 404 }));
  });
});

describe("concurrent draft edits", () => {
  it("exposes the stored revision on the active draft", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      state: "draft",
      draft_json: baseDraft(),
      revision: "rev-1",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    const active = await loadActiveDraft(4, 1);
    expect(active?.revision).toBe("rev-1");
  });

  it("rejects a stale expected revision without mutating the draft", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(
      updateDraft({
        draftId: 9,
        conversationId: 4,
        groupId: 7,
        userId: 1,
        draft: baseDraft({ amountCents: 1301 }),
        expectedRevision: "rev-1",
      })
    ).rejects.toMatchObject({ status: 409 });
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("md5(draft_json::text)");
    expect(statement).toContain("state = 'draft'");
  });

  it("saves when the expected revision matches and returns the new revision", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      state: "draft",
      draft_json: baseDraft({ amountCents: 1301 }),
      revision: "rev-2",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    const updated = await updateDraft({
      draftId: 9,
      conversationId: 4,
      groupId: 7,
      userId: 1,
      draft: baseDraft({ amountCents: 1301 }),
      expectedRevision: "rev-1",
    });
    expect(updated.revision).toBe("rev-2");
    expect(updated.fields?.amountCents).toBe(1301);
  });
});

describe("cancel leaves no expense", () => {
  it("cancels the active preview with a draft-only update", async () => {
    const recorded = installTransaction([[], [{ prior_state: "draft", cancelled: true }]]);
    await expect(cancelDraft({ groupId: 7, userId: 1, conversationId: 4, draftId: 9 }))
      .resolves.toEqual({ ok: true, cancelled: true });
    const statement = recorded.join("\n");
    expect(statement).toContain("UPDATE ai_chat_drafts");
    expect(statement).toContain("state = 'cancelled'");
    expect(statement).not.toContain("INSERT INTO expenses");
    expect(statement).not.toContain("expense_shares");
    expect(statement).not.toContain("settlements");
  });

  it("is idempotent for an already-cancelled preview", async () => {
    installTransaction([[], [{ prior_state: "cancelled", cancelled: false }]]);
    await expect(cancelDraft({ groupId: 7, userId: 1, conversationId: 4, draftId: 9 }))
      .resolves.toEqual({ ok: true, cancelled: false });
  });

  it("refuses to cancel an already recorded preview", async () => {
    installTransaction([[], [{ prior_state: "confirmed", cancelled: false }]]);
    await expect(cancelDraft({ groupId: 7, userId: 1, conversationId: 4, draftId: 9 }))
      .rejects.toMatchObject({ status: 409 });
  });

  it("hides another user's draft", async () => {
    installTransaction([[], []]);
    await expect(cancelDraft({ groupId: 7, userId: 1, conversationId: 4, draftId: 9 }))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe("message evidence links", () => {
  function assistantRow(evidenceLinks: unknown[], body = "You owe Ben $5.00") {
    return {
      id: 9,
      role: "assistant",
      body,
      status: "complete",
      created_at: "2026-12-05T00:00:00Z",
      evidence_links: evidenceLinks,
      attachments: [],
    };
  }

  const balancesLink = { kind: "balances", label: "Group balances", href: "/groups/7?tab=balances", recordId: null };

  it("keeps an explanation whose records are all still accessible", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5 },
      balancesLink,
    ])]);
    db.sql.mockResolvedValueOnce([{ id: "5" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(page.messages[0].links.map((link) => link.label)).toEqual(["Dinner", "Group balances"]);
    const statement = (db.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("group_members");
    expect(statement).toContain("unit_id IS NULL");
    expect(db.sql.mock.calls[1].slice(1)).toContain(1);
  });

  it("withholds an explanation when a linked expense was deleted", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5 },
      balancesLink,
    ])]);
    db.sql.mockResolvedValueOnce([]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links).toEqual([balancesLink]);
  });

  it("withholds an explanation when a linked repayment is no longer accessible", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5 },
      { kind: "repayment", label: "Repayment (2026-12-02)", href: "/groups/7?tab=balances", recordId: 8 },
      balancesLink,
    ])]);
    db.sql.mockResolvedValueOnce([{ id: "5" }]);
    db.sql.mockResolvedValueOnce([]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links.map((link) => link.kind)).toEqual(["balances"]);
    expect(page.messages[0].links.some((link) => link.href.includes("payment="))).toBe(false);
    expect(page.messages[0].body).not.toContain("Repayment (2026-12-02)");
    const statement = (db.sql.mock.calls[2][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("settlements");
    expect(statement).toContain("group_members");
  });

  it("withholds an explanation whose adjustment link has no record id", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "adjustment", label: "Adjustment: Trip", href: "/groups/7?tab=balances", recordId: null },
    ])]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links).toEqual([]);
    expect(db.sql).toHaveBeenCalledTimes(1);
  });

  it("withholds an explanation when an adjustment is no longer visible", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "adjustment", label: "Adjustment: Trip", href: "/groups/7?tab=balances", recordId: 6 },
    ])]);
    db.sql.mockResolvedValueOnce([]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links.some((link) => link.href.includes("adjustment="))).toBe(false);
    expect(page.messages[0].body).not.toContain("Adjustment: Trip");
    const statement = (db.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("group_obligations");
    expect(statement).toContain("group_members");
  });

  it("keeps user messages and ordinary expense replies intact", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 4, role: "assistant", body: "Ready to record dinner", status: "complete", created_at: "x", evidence_links: [], attachments: [],
    }, {
      id: 3, role: "user", body: "Dinner was $20", status: "complete", created_at: "x", evidence_links: [], attachments: [],
    }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages.map((message) => message.body)).toEqual(["Dinner was $20", "Ready to record dinner"]);
    expect(db.sql).toHaveBeenCalledTimes(1);
  });

  it("applies the same visibility checks to archived pages", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "repayment", label: "Repayment (2026-12-02)", href: "/groups/7?tab=balances", recordId: 8 },
    ])]);
    db.sql.mockResolvedValueOnce([]);
    const page = await loadConversationMessages(4, 7, 1, 50, 20);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(db.sql.mock.calls[0].slice(1)).toContain(20);
  });

  it("stores evidence links with an appended assistant message", async () => {
    db.sql.mockResolvedValueOnce([{ id: "9" }]);
    const id = await appendMessage({
      conversationId: 4,
      role: "assistant",
      body: "You owe Ben $5.00",
      evidenceLinks: [{ kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5 }],
    });
    expect(id).toBe(9);
    const values = db.sql.mock.calls[0].slice(1) as unknown[];
    expect(values.find((value) => typeof value === "string" && value.includes("/groups/7?expense=5"))).toBeTruthy();
  });

  it("loads only the uncompacted window in order", async () => {
    db.sql.mockResolvedValueOnce([
      { role: "assistant", body: "newer" },
      { role: "user", body: "older" },
    ]);
    const window = await loadRouterWindow(4, 2, 9, 4);
    expect(window).toEqual([
      { role: "user", body: "older" },
      { role: "assistant", body: "newer" },
    ]);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("id >");
    expect(statement).toContain("id <");
    expect(statement).toContain("evidence_links");
    expect(statement).toContain("jsonb_array_length");
  });

  it("excludes assistant debt answers from the router history", async () => {
    db.sql.mockResolvedValueOnce([{ role: "user", body: "hi" }]);
    const history = await loadRouterHistory(4);
    expect(history).toEqual([{ role: "user", body: "hi" }]);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("NOT (role = 'assistant'");
    expect(statement).toContain("jsonb_array_length(evidence_links) > 0");
  });
});
