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
  assertAiChatAccess,
  assertConversationOwner,
  cancelDraft,
  confirmDraft,
  interpretConfirmResult,
  loadAiChatContext,
  parseDraftInput,
  requireAiChatGroup,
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

describe("once-only confirm", () => {
  it("records a draft once and reports the new expense", async () => {
    const recorded = installTransaction([
      [],
      [{ prior_state: "draft", new_expense_id: "55", existing_expense_id: null }],
    ]);
    const outcome = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
      draft: baseDraft(),
    });
    expect(outcome).toEqual({ ok: true, expenseId: 55, idempotent: false });
    const statement = recorded.join("\n");
    expect(statement).toContain("FOR UPDATE OF d");
    expect(statement).toContain("WHERE t.state = 'draft'");
    expect(statement).toContain("confirmed_expense_id = ne.id");
    expect(statement).toContain("INSERT INTO expense_shares");
  });

  it("returns the same expense on a double confirm and on a retry", async () => {
    installTransaction([[], [{ prior_state: "confirmed", new_expense_id: null, existing_expense_id: "55" }]]);
    const retry = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d",
      draft: baseDraft(),
    });
    expect(retry).toEqual({ ok: true, expenseId: 55, idempotent: true });

    installTransaction([[], [{ prior_state: "confirmed", new_expense_id: null, existing_expense_id: null }]]);
    const deletedExpense = await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: "8a0d6f6e-2f2e-4c8e-a9b1-1d2c3b4a5f60",
      draft: baseDraft(),
    });
    expect(deletedExpense).toEqual({ ok: true, expenseId: null, idempotent: true });
  });

  it("interprets every locked draft state", () => {
    expect(interpretConfirmResult({ prior_state: "draft", new_expense_id: 12, existing_expense_id: null }))
      .toEqual({ ok: true, expenseId: 12, idempotent: false });
    expect(interpretConfirmResult({ prior_state: "confirmed", new_expense_id: null, existing_expense_id: 12 }))
      .toEqual({ ok: true, expenseId: 12, idempotent: true });
    expect(() => interpretConfirmResult({ prior_state: "cancelled", new_expense_id: null, existing_expense_id: null }))
      .toThrow(expect.objectContaining({ status: 409 }));
    expect(() => interpretConfirmResult(undefined)).toThrow(expect.objectContaining({ status: 404 }));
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
