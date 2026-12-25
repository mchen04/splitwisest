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
  cancelDraftById,
  cancelDraft,
  claimUserMessage,
  confirmDraft,
  draftSourceRefs,
  finalizeAssistantReply,
  interpretConfirmResult,
  loadActiveDraft,
  loadAiChatContext,
  loadConversationMessages,
  loadRouterWindow,
  messageSourceRefs,
  parseDraftInput,
  proposalHistoryNote,
  requireAiChatGroup,
  saveActiveDraft,
  sourceContributorKeys,
  storedRequestMatches,
  updateDraft,
  WITHHELD_DEBT_BODY,
} from "../ai-expense-chat";
import type { AiDraftInput } from "../ai-expense-draft";
import type { AiProposal } from "../ai-expense-chat";
import { buildRouterMessages } from "../ai-expense-prompt";

describe("stored request attachment matching", () => {
  const first = { filename: "a.png", mime: "image/png", data: Buffer.from("first") };
  const second = { filename: "b.png", mime: "image/png", data: Buffer.from("second") };

  it("accepts a partially stored attachment set so the retry can fill the rest", () => {
    expect(storedRequestMatches({
      id: 10,
      body: "coffee",
      attachments: [{ ...first, sizeBytes: first.data.length }],
    }, "coffee", [first, second])).toBe(true);
  });

  it("rejects an attachment that is not part of the incoming request", () => {
    expect(storedRequestMatches({
      id: 10,
      body: "coffee",
      attachments: [{ ...second, sizeBytes: second.data.length }],
    }, "coffee", [first])).toBe(false);
  });

  it("rejects different bytes for the same attachment name", () => {
    expect(storedRequestMatches({
      id: 10,
      body: "coffee",
      attachments: [{ ...first, data: Buffer.from("other"), sizeBytes: 5 }],
    }, "coffee", [first])).toBe(false);
  });
});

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
  db.transaction.mockImplementation((run: unknown) => {
    const queries = typeof run === "function" ? run(db.sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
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
    expect(outcome).toEqual({ ok: true, expenseId: 55, idempotent: false, receipt: null });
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
    expect(retry).toEqual({ ok: true, expenseId: 55, idempotent: true, receipt: null });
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
    expect(deletedExpense).toEqual({ ok: true, expenseId: null, idempotent: true, receipt: null });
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
      .toEqual({ ok: true, expenseId: 12, idempotent: false, receipt: null });
    expect(interpretConfirmResult(confirmed, requestId))
      .toEqual({ ok: true, expenseId: 12, idempotent: true, receipt: null });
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
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const active = await loadActiveDraft(4, 1, 7);
    expect(active?.revision).toBe("rev-1");
  });

  it("hides an active draft whose source group is no longer readable", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      group_id: 7,
      state: "draft",
      draft_json: baseDraft(),
      source_refs: [{ ref: "group:9", groupId: 9 }],
      revision: "rev-1",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    db.sql.mockResolvedValueOnce([]);
    await expect(loadActiveDraft(4, 1, 7)).resolves.toBeNull();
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

describe("message source references", () => {
  function assistantRow(
    evidenceLinks: unknown[],
    options: { sourceRefs?: unknown; body?: string; role?: string; id?: number } = {}
  ) {
    return {
      id: options.id ?? 9,
      role: options.role ?? "assistant",
      body: options.body ?? "You owe Ben $5.00",
      status: "complete",
      created_at: "2026-12-05T00:00:00Z",
      evidence_links: evidenceLinks,
      source_refs: options.sourceRefs,
      attachments: [],
    };
  }

  const balancesLink = { kind: "balances" as const, label: "Group balances", href: "/groups/7?tab=balances", recordId: null };
  const expenseLink = { kind: "expense" as const, label: "Dinner", href: "/groups/7?expense=5", recordId: 5 };
  const groupRef7 = { ref: "group:7", groupId: 7 };

  it("derives legacy assistant dependencies from the chat group and evidence links", () => {
    expect(messageSourceRefs({
      role: "assistant",
      evidence_links: [
        { kind: "expense", label: "Home rent", href: "/groups/9?expense=5", recordId: 5 },
      ],
    }, 7)).toEqual([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:5", groupId: 9 },
    ]);
    expect(messageSourceRefs({ role: "user", evidence_links: [] }, 7)).toEqual([]);
  });

  it("uses the group for a legacy draft dependency", () => {
    expect(draftSourceRefs({ group_id: 7 }, 7)).toEqual([{ ref: "group:7", groupId: 7 }]);
    expect(draftSourceRefs({ source_refs: [{ ref: "group:9", groupId: 9 }], group_id: 7 }, 7))
      .toEqual([{ ref: "group:9", groupId: 9 }]);
  });

  it("keeps a message whose source refs are all accessible", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([expenseLink, balancesLink], {
      sourceRefs: [groupRef7, { ref: "expense:5", groupId: 7 }],
    })]);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(page.messages[0].links.map((link) => link.label)).toEqual(["Dinner", "Group balances"]);
  });

  it("keeps answer-named message, recurring and unit links after reload", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "message", label: "Message in Eaters (2026-12-06)", href: "/groups/7?tab=chat&message=93", recordId: 93 },
      { kind: "recurring", label: "Weekly kombucha (weekly, active)", href: "/groups/7?recurring=5", recordId: 5 },
      { kind: "unit", label: "Apartment 4B (unit)", href: "/groups/7?tab=balances&unit=5", recordId: 5 },
    ], {
      body: "Yes. The Eaters group chat mentioned it.",
      sourceRefs: [
        groupRef7,
        { ref: "message:93", groupId: 7 },
        { ref: "recurring:5", groupId: 7 },
        { ref: "unit:5", groupId: 7 },
      ],
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "93", channel: "group", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("Yes. The Eaters group chat mentioned it.");
    expect(page.messages[0].links.map((link) => link.href)).toEqual([
      "/groups/7?tab=chat&message=93",
      "/groups/7?recurring=5",
      "/groups/7?tab=balances&unit=5",
    ]);
  });

  it("keeps a search-only answer with 25 expense refs visible on reload", async () => {
    const refs = [
      groupRef7,
      ...Array.from({ length: 25 }, (_, index) => ({ ref: `expense:${144 - index}`, groupId: 7 })),
    ];
    const rows = Array.from({ length: 25 }, (_, index) => ({ id: String(144 - index), group_id: "7" }));
    db.sql.mockResolvedValueOnce([assistantRow([], {
      body: "You have 25 coffee runs.",
      sourceRefs: refs,
    })]);
    db.sql.mockResolvedValueOnce(rows);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You have 25 coffee runs.");
    expect(page.messages[0].sourceRefs).toHaveLength(26);
    expect(page.messages[0].sourceRefs?.every((ref) => typeof ref.groupId === "number")).toBe(true);
  });

  it("batches one access lookup for a multi-message page", async () => {
    db.sql.mockResolvedValueOnce([
      assistantRow([], { id: 9, sourceRefs: [groupRef7, { ref: "expense:5", groupId: 7 }] }),
      assistantRow([], { id: 8, sourceRefs: [groupRef7, { ref: "expense:6", groupId: 7 }] }),
    ]);
    db.sql.mockResolvedValueOnce([
      { id: "5", group_id: "7" },
      { id: "6", group_id: "7" },
    ]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages).toHaveLength(2);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.transaction.mock.calls[0][1]).toEqual({ readOnly: true });
    expect(db.sql).toHaveBeenCalledTimes(3);
  });

  it("withholds when a source group is no longer readable even if the displayed links are Eaters-only", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([expenseLink], {
      sourceRefs: [groupRef7, { ref: "expense:5", groupId: 7 }, { ref: "group:9", groupId: 9 }],
    })]);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links).toEqual([]);
  });

  it("keeps a legacy message whose linked expense was deleted while the viewer stays in the group", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([expenseLink, balancesLink])]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([{ group_id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(page.messages[0].links.map((link) => link.label)).toEqual(["Dinner", "Group balances"]);
  });

  it("keeps a legacy Eaters-only message and its visible links", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([expenseLink, balancesLink])]);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(page.messages[0].links.map((link) => link.label)).toEqual(["Dinner", "Group balances"]);
  });

  it("withholds a legacy message that links a Home record after leaving Home", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([
      { kind: "expense", label: "Home rent", href: "/groups/9?expense=5", recordId: 5 },
    ])]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(WITHHELD_DEBT_BODY);
    expect(page.messages[0].links).toEqual([]);
  });

  it("keeps legacy user messages visible regardless of their links", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([expenseLink], { role: "user", body: "Home rent" })]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("Home rent");
  });

  it("keeps ordinary replies and user messages intact", async () => {
    db.sql.mockResolvedValueOnce([
      assistantRow([], { id: 4 }),
      assistantRow([], { role: "user", body: "Dinner was $20", id: 3 }),
    ]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages.map((message) => message.body)).toEqual(["Dinner was $20", "You owe Ben $5.00"]);
  });

  it("applies the same visibility checks to archived pages", async () => {
    db.sql.mockResolvedValueOnce([assistantRow([], { sourceRefs: [groupRef7] })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50, 20);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(db.sql.mock.calls[0].slice(1)).toContain(20);
  });

  it("stores source refs with an appended message", async () => {
    db.sql.mockResolvedValueOnce([{ id: "9" }]);
    const id = await appendMessage({
      conversationId: 4,
      role: "assistant",
      body: "You owe Ben $5.00",
      evidenceLinks: [expenseLink],
      sourceRefs: [groupRef7, { ref: "expense:5", groupId: 7 }],
    });
    expect(id).toBe(9);
    const values = db.sql.mock.calls[0].slice(1) as unknown[];
    expect(values.some((value) => typeof value === "string" && value.includes("expense:5"))).toBe(true);
    expect(values.some((value) => typeof value === "string" && value.includes("group:7"))).toBe(true);
  });

  it("keeps only the uncompacted window in order and includes visible source refs", async () => {
    db.sql.mockResolvedValueOnce([
      { role: "assistant", body: "newer", evidence_links: [], source_refs: null },
      { role: "user", body: "older", evidence_links: [], source_refs: null },
    ]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const window = await loadRouterWindow(4, 2, 9, 4, 1, 7);
    expect(window).toEqual([
      { role: "user", body: "older", sourceRefs: [] },
      { role: "assistant", body: "newer", sourceRefs: [groupRef7] },
    ]);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("id >");
    expect(statement).toContain("id <");
    expect(statement).toContain("source_refs");
    expect(statement).not.toContain("jsonb_array_length");
  });

  it("omits an expired answer from the router window entirely", async () => {
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([
      { role: "assistant", body: "You owe Ben $5.00", evidence_links: [], source_refs: [groupRef7, { ref: "group:9", groupId: 9 }] },
    ]);
    const window = await loadRouterWindow(4, 2, 9, 4, 1, 7);
    expect(window).toEqual([]);
  });

  it("keeps a history message out of the model window when its person source is inaccessible", async () => {
    db.sql.mockResolvedValueOnce([
      { role: "assistant", body: "Ben owes you $5.00", evidence_links: [], source_refs: [{ ref: "person:9", groupId: null }] },
    ]);
    db.sql.mockResolvedValueOnce([]);
    const window = await loadRouterWindow(4, 2, 9, 4, 1, 7);
    expect(window).toEqual([]);
  });

  it("keeps a legacy mismatch row out of the model history", async () => {
    db.sql.mockResolvedValueOnce([
      { role: "assistant", body: "Ben owes you $5.00", status: "mismatch", evidence_links: [], source_refs: null },
    ]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const window = await loadRouterWindow(4, 2, 9, 4, 1, 7);
    expect(window).toEqual([]);
  });
});

describe("trusted confirmation events", () => {
  const requestId = "2f5c4c62-6a3f-4c2a-9d1f-3c0a1a2b3c4d";

  it("records an app event on the confirmation row", async () => {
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
    await confirmDraft({
      groupId: 7,
      groupCurrency: "USD",
      user: { id: 1, displayName: "Ada" },
      conversationId: 4,
      draftId: 9,
      confirmRequestId: requestId,
      revision: "rev-1",
      draft: baseDraft(),
    });
    const statement = recorded.join("\n");
    expect(statement).toContain("app_event");
    expect(statement).toContain("'expense_confirmed'");
    expect(statement).toContain("'receipt'");
  });

  it("returns message.event with an expense href and message.check", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      role: "assistant",
      body: "Recorded \"Dinner\" for $10.00.",
      status: "complete",
      created_at: "2026-12-05T00:00:00Z",
      evidence_links: [],
      source_refs: [{ ref: "group:7", groupId: 7 }],
      app_event: {
        type: "expense_confirmed",
        expenseId: 55,
        title: "Dinner",
        amountCents: 1000,
        currency: "USD",
        date: "2026-12-04",
        payerId: 1,
        receipt: { location: "private_chat", messageId: 41 },
      },
      ledger_check: {
        status: "checked",
        facts: [{ text: "Eaters: you owe Ben $10.00", scope: "group", groupId: 7, groupName: "Eaters", informational: false }],
        unverified: ["Sushi night was $30.00", "Taxi was $12.00"],
        unverifiedReasons: { "Sushi night was $30.00": "ambiguous" },
      },
      attachments: [],
    }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].event).toEqual({
      type: "expense_confirmed",
      expenseId: 55,
      href: "/groups/7?expense=55",
      title: "Dinner",
      amountCents: 1000,
      currency: "USD",
      date: "2026-12-04",
      receipt: { location: "private_chat", messageId: 41 },
    });
    expect(page.messages[0].check).toMatchObject({
      status: "checked",
      facts: [{ text: "Eaters: you owe Ben $10.00", scope: "group", groupId: 7, groupName: "Eaters", informational: false }],
      unverifiedReasons: { "Sushi night was $30.00": "ambiguous" },
      unverifiedCount: 2,
      unverifiedListedCount: 2,
    });
  });

  it("explains that an abandoned staged preview expired", () => {
    expect(() => interpretConfirmResult({
      prior_state: "staged",
      revision_matches: true,
      existing_request_id: null,
      new_expense_id: null,
      existing_expense_id: null,
    }, requestId)).toThrowError("That expense preview expired before it was saved. Ask again for a fresh preview.");
  });
});

describe("draft proposal", () => {
  it("keeps the original proposal and marks user edits", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      group_id: 7,
      state: "draft",
      draft_json: baseDraft({ amountCents: 1300 }),
      proposal: baseDraft(),
      revision: "rev-2",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const active = await loadActiveDraft(4, 1, 7);
    expect(active?.proposal?.amountCents).toBe(1000);
    expect(active?.fields?.amountCents).toBe(1300);
    expect(active?.edited).toBe(true);
  });

  it("reports edited false when the draft still equals the proposal", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      group_id: 7,
      state: "draft",
      draft_json: baseDraft(),
      proposal: baseDraft(),
      revision: "rev-1",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const active = await loadActiveDraft(4, 1, 7);
    expect(active?.edited).toBe(false);
  });

  it("keeps a draft whose earlier-viewed expense was deleted while the viewer stays in the group", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("FROM ai_chat_drafts")) {
        return Promise.resolve([{
          id: 9,
          group_id: 7,
          state: "draft",
          draft_json: baseDraft(),
          proposal: baseDraft(),
          source_refs: [{ ref: "group:7", groupId: 7 }, { ref: "expense:5", groupId: 7 }],
          revision: "rev-1",
          confirm_request_id: null,
          confirmed_expense_id: null,
          created_at: "2026-12-05T00:00:00Z",
          updated_at: "2026-12-05T00:00:00Z",
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: "7" }]);
      if (text.includes("SELECT group_id FROM group_members")) return Promise.resolve([{ group_id: "7" }]);
      return Promise.resolve([]);
    });
    await expect(loadActiveDraft(4, 1, 7)).resolves.not.toBeNull();
  });

  it("hides a draft after leaving the earlier-viewed group", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 9,
      group_id: 7,
      state: "draft",
      draft_json: baseDraft(),
      proposal: baseDraft(),
      source_refs: [{ ref: "group:7", groupId: 7 }, { ref: "expense:5", groupId: 7 }],
      revision: "rev-1",
      confirm_request_id: null,
      confirmed_expense_id: null,
      created_at: "2026-12-05T00:00:00Z",
      updated_at: "2026-12-05T00:00:00Z",
    }]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([]);
    await expect(loadActiveDraft(4, 1, 7)).resolves.toBeNull();
  });

  it("never shows an abandoned staged attempt as the active draft", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(loadActiveDraft(4, 1, 7)).resolves.toBeNull();
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("state = 'draft'");
    expect(statement).not.toContain("staged");
  });
});

describe("message status payload", () => {
  it("returns complete for a stored mismatch row while keeping the check", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 10,
      role: "assistant",
      body: "Bad figure.\n\nThe reply's record count was corrected from your ledger; the checked figures are listed below.",
      status: "mismatch",
      created_at: "2026-12-05T00:00:00Z",
      evidence_links: [],
      source_refs: [{ ref: "group:7", groupId: 7 }],
      ledger_check: { status: "mismatch", facts: [] },
      app_event: null,
      attachments: [],
    }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].status).toBe("complete");
    expect(page.messages[0].check?.status).toBe("mismatch");
  });

  it("returns the clientRequestId on a stored user message", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 11,
      role: "user",
      body: "coffee",
      status: "complete",
      created_at: "2026-12-05T00:00:00Z",
      evidence_links: [],
      source_refs: null,
      ledger_check: null,
      app_event: null,
      attachments: [],
      client_request_id: "11111111-1111-4111-8111-111111111111",
    }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].clientRequestId).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("proposal history", () => {
  function proposalRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 10,
      role: "assistant",
      body: "It isn't saved yet, so check the preview and confirm it",
      status: "complete",
      created_at: "2026-12-06T00:00:00Z",
      evidence_links: [],
      source_refs: [{ ref: "group:7", groupId: 7 }],
      ledger_check: null,
      app_event: null,
      attachments: [],
      proposal_draft_id: 9,
      proposal_state: "draft",
      proposal_draft_json: baseDraft({ title: "Coffee", amountCents: 1850 }),
      proposal_json: baseDraft({ title: "Coffee", amountCents: 1850 }),
      proposal_expense_id: null,
      proposal_superseded: false,
      proposal_saved: null,
      ...overrides,
    };
  }

  it("keeps three successive proposals as their own snapshots and states", async () => {
    db.sql.mockResolvedValueOnce([
      proposalRow({
        id: 13,
        proposal_draft_id: 10,
        proposal_state: "draft",
        proposal_json: baseDraft({ title: "Lunch", amountCents: 3000 }),
        proposal_draft_json: baseDraft({ title: "Lunch", amountCents: 3000 }),
      }),
      proposalRow({
        id: 12,
        proposal_draft_id: 9,
        proposal_state: "replaced",
        proposal_json: baseDraft({ title: "Juice", amountCents: 440 }),
        proposal_draft_json: baseDraft({ title: "Juice", amountCents: 440 }),
      }),
      proposalRow({
        id: 11,
        proposal_draft_id: 8,
        proposal_state: "replaced",
        proposal_json: baseDraft({ title: "Muffin", amountCents: 725 }),
        proposal_draft_json: baseDraft({ title: "Muffin", amountCents: 725 }),
      }),
    ]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages.map((message) => message.proposal)).toEqual([
      expect.objectContaining({ draftId: 8, state: "replaced", title: "Muffin", amountCents: 725 }),
      expect.objectContaining({ draftId: 9, state: "replaced", title: "Juice", amountCents: 440 }),
      expect.objectContaining({ draftId: 10, state: "pending", title: "Lunch", amountCents: 3000 }),
    ]);
  });

  it("reads a confirmed proposal as saved with the edited stored shares", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({
      proposal_state: "confirmed",
      proposal_expense_id: 55,
      proposal_receipt_message_id: 41,
      proposal_saved: {
        expenseId: 55,
        groupId: 7,
        title: "Coffee",
        amountCents: 1850,
        currency: "USD",
        date: "2026-12-06",
        payerName: "Mia",
        shares: [{ userId: 1, name: "Mia", amountCents: 925 }, { userId: 2, name: "Ben", amountCents: 925 }],
      },
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal).toMatchObject({
      draftId: 9,
      state: "saved",
      title: "Coffee",
      amountCents: 1850,
      saved: {
        expenseId: 55,
        href: "/groups/7?expense=55",
        receipt: { location: "private_chat", messageId: 41 },
        shares: [{ userId: 1, name: "Mia", amountCents: 925 }, { userId: 2, name: "Ben", amountCents: 925 }],
      },
    });
  });

  it("keeps the saved record on the message and the edited original only as its labelled snapshot", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({
      proposal_draft_json: baseDraft({ title: "Harbor Lights Diner", amountCents: 4638 }),
      proposal_json: baseDraft({ title: "Harbor Lights Diner", amountCents: 4638 }),
      proposal_state: "confirmed",
      proposal_expense_id: 55,
      proposal_saved: {
        expenseId: 55,
        groupId: 7,
        title: "Harbor Lights Diner",
        amountCents: 4637,
        currency: "USD",
        date: "2026-12-06",
        payerName: "Mia",
        payerId: 1,
        splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 500 }, { userId: 2, name: "Ben", amountCents: 500 }],
      },
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal).toMatchObject({
      state: "saved",
      title: "Harbor Lights Diner",
      amountCents: 4638,
      savedWithEdits: true,
      saved: { expenseId: 55, amountCents: 4637, title: "Harbor Lights Diner" },
      original: { title: "Harbor Lights Diner", amountCents: 4638 },
    });
  });

  it("reads a cancelled proposal as cancelled", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({ proposal_state: "cancelled" })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal?.state).toBe("cancelled");
  });

  it("reads an earlier proposal superseded by a re-proposal as replaced", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({ proposal_superseded: true })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal?.state).toBe("replaced");
  });

  it("marks a saved proposal edited when the shares changed with the same total", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({
      proposal_draft_json: baseDraft(),
      proposal_json: baseDraft(),
      proposal_state: "confirmed",
      proposal_expense_id: 55,
      proposal_saved: {
        expenseId: 55,
        groupId: 7,
        title: "Dinner",
        amountCents: 1000,
        currency: "USD",
        date: "2026-12-04",
        payerName: "Mia",
        payerId: 1,
        splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 501 }, { userId: 2, name: "Ben", amountCents: 499 }],
      },
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal?.savedWithEdits).toBe(true);
  });

  it("keeps savedWithEdits false when every compared field and share matches", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({
      proposal_draft_json: baseDraft(),
      proposal_json: baseDraft(),
      proposal_state: "confirmed",
      proposal_expense_id: 55,
      proposal_saved: {
        expenseId: 55,
        groupId: 7,
        title: "Dinner",
        amountCents: 1000,
        currency: "USD",
        date: "2026-12-04",
        payerName: "Mia",
        payerId: 1,
        splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 500 }, { userId: 2, name: "Ben", amountCents: 500 }],
      },
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal?.savedWithEdits).toBe(false);
  });

  it("marks a saved proposal edited when the payer changed even though the shares match", async () => {
    db.sql.mockResolvedValueOnce([proposalRow({
      proposal_draft_json: baseDraft(),
      proposal_json: baseDraft(),
      proposal_state: "confirmed",
      proposal_expense_id: 55,
      proposal_saved: {
        expenseId: 55,
        groupId: 7,
        title: "Dinner",
        amountCents: 1000,
        currency: "USD",
        date: "2026-12-04",
        payerName: "Ben",
        payerId: 2,
        splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 500 }, { userId: 2, name: "Ben", amountCents: 500 }],
      },
    })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].proposal?.savedWithEdits).toBe(true);
  });

  it("marks the check as referring to the original suggestion once saved or cancelled", async () => {
    const ledgerCheck = { status: "checked", facts: [], unverified: [], contradictions: [] };
    db.sql.mockResolvedValueOnce([proposalRow({ proposal_state: "cancelled", ledger_check: ledgerCheck })]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].check?.appliesTo).toBe("original_suggestion");
  });

  const harborProposal = (overrides: Partial<AiProposal> = {}): AiProposal => ({
    draftId: 9,
    state: "saved",
    title: "Harbor Lights Diner",
    amountCents: 4638,
    currency: "USD",
    savedWithEdits: true,
    saved: {
      expenseId: 55,
      href: "/groups/7?expense=55",
      title: "Harbor Lights Diner",
      amountCents: 4637,
      currency: "USD",
      date: "2026-12-06",
      payerName: "Mia",
      payerId: 1,
      splitMethod: "equal",
      shares: [{ userId: 1, name: "Mia", amountCents: 1546 }, { userId: 2, name: "Ben", amountCents: 1546 }, { userId: 3, name: "Zoe", amountCents: 1545 }],
      receipt: null,
    },
    original: {
      title: "Harbor Lights Diner",
      amountCents: 4638,
      currency: "USD",
      date: "2026-12-06",
      payerId: 1,
      splitMethod: "equal",
      shares: [{ userId: 1, amountCents: 1546 }, { userId: 2, amountCents: 1546 }, { userId: 3, amountCents: 1546 }],
    },
    ...overrides,
  });

  it("reports the saved record and labels an edited original as a superseded original", () => {
    const note = proposalHistoryNote(harborProposal());
    expect(note).toMatchObject({
      state: "saved",
      recorded: true,
      savedExpense: {
        expenseId: 55,
        title: "Harbor Lights Diner",
        amountCents: 4637,
        payerName: "Mia",
        shares: [{ userId: 1, name: "Mia", amountCents: 1546 }, { userId: 2, name: "Ben", amountCents: 1546 }, { userId: 3, name: "Zoe", amountCents: 1545 }],
      },
      originalSuggestion: {
        status: "superseded_original",
        neverRecorded: true,
        amountCents: 4638,
      },
    });
    expect((note as unknown as Record<string, unknown>).amountCents).toBeUndefined();
  });

  it("reports saved shares as the fact when only the shares changed", () => {
    const note = proposalHistoryNote(harborProposal({
      amountCents: 4637,
      savedWithEdits: true,
      original: {
        title: "Harbor Lights Diner",
        amountCents: 4637,
        currency: "USD",
        date: "2026-12-06",
        payerId: 1,
        splitMethod: "equal",
        shares: [{ userId: 1, amountCents: 1546 }, { userId: 2, amountCents: 1546 }, { userId: 3, amountCents: 1546 }],
      },
      saved: {
        expenseId: 55,
        href: "/groups/7?expense=55",
        title: "Harbor Lights Diner",
        amountCents: 4637,
        currency: "USD",
        date: "2026-12-06",
        payerName: "Mia",
        payerId: 1,
        splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 1546 }, { userId: 2, name: "Ben", amountCents: 1546 }, { userId: 3, name: "Zoe", amountCents: 1545 }],
        receipt: null,
      },
    }));
    expect(note?.savedExpense?.shares).toEqual([
      { userId: 1, name: "Mia", amountCents: 1546 },
      { userId: 2, name: "Ben", amountCents: 1546 },
      { userId: 3, name: "Zoe", amountCents: 1545 },
    ]);
    expect(note?.originalSuggestion?.shares).toEqual([
      { userId: 1, amountCents: 1546 },
      { userId: 2, amountCents: 1546 },
      { userId: 3, amountCents: 1546 },
    ]);
  });

  it("says cancelled and replaced proposals recorded nothing", () => {
    expect(proposalHistoryNote(harborProposal({ state: "cancelled", saved: null }))).toEqual({
      draftId: 9,
      state: "cancelled",
      recorded: false,
      nothingWasRecorded: true,
    });
    expect(proposalHistoryNote(harborProposal({ state: "replaced", saved: null }))).toEqual({
      draftId: 9,
      state: "replaced",
      recorded: false,
      nothingWasRecorded: true,
    });
  });

  it("sends the saved amount and not the stale original as the saved fact to the router", async () => {
    db.sql.mockResolvedValueOnce([{
      role: "assistant",
      body: "Recorded \"Harbor Lights Diner\" for $46.37.",
      status: "complete",
      source_refs: [{ ref: "group:7", groupId: 7 }],
      evidence_links: [],
      app_event: {
        type: "expense_confirmed", expenseId: 55, title: "Harbor Lights Diner",
        amountCents: 4637, currency: "USD", date: "2026-12-06",
      },
      proposal_draft_id: 9,
      proposal_state: "confirmed",
      proposal_draft_json: baseDraft({ title: "Harbor Lights Diner", amountCents: 4638 }),
      proposal_json: baseDraft({ title: "Harbor Lights Diner", amountCents: 4638 }),
      proposal_expense_id: 55,
      proposal_receipt_message_id: null,
      proposal_superseded: false,
      proposal_saved: {
        expenseId: 55, groupId: 7, title: "Harbor Lights Diner", amountCents: 4637, currency: "USD",
        date: "2026-12-06", payerName: "Mia", payerId: 1, splitMethod: "equal",
        shares: [{ userId: 1, name: "Mia", amountCents: 500 }, { userId: 2, name: "Ben", amountCents: 500 }],
      },
    }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    const messages = buildRouterMessages({
      context: {
        groupId: 7,
        groupName: "Eaters",
        currency: "USD",
        members: [{ id: 1, displayName: "Mia", username: "mia" }, { id: 2, displayName: "Ben", username: "ben" }],
        categories: [],
      },
      activeDraft: null,
      history: window,
      userText: "any friend requests?",
    });
    const content = messages[1].content as string;
    const events = [...content.matchAll(/<app_event>([\s\S]*?)<\/app_event>/g)].map((match) =>
      JSON.parse(match[1].replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"))
    );
    const proposalEvent = events.find((event) => event.type === "expense_proposal");
    expect(proposalEvent).toMatchObject({
      state: "saved",
      recorded: true,
      savedExpense: { expenseId: 55, amountCents: 4637 },
      originalSuggestion: { status: "superseded_original", neverRecorded: true, amountCents: 4638 },
    });
    expect(events.filter((event) => event.type === "expense_confirmed")[0]).toMatchObject({ amountCents: 4637 });
  });
});

describe("draft proposal records", () => {
  it("inserts a fresh draft and retires the previous active one", async () => {
    const statements = installTransaction([
      [], [], [], [{ id: 8 }],
      [], [], [], [{ id: 9 }],
    ]);
    await expect(saveActiveDraft({
      conversationId: 4,
      groupId: 7,
      userId: 1,
      draft: baseDraft({ title: "Muffin", amountCents: 725 }),
    })).resolves.toBe(8);
    await expect(saveActiveDraft({
      conversationId: 4,
      groupId: 7,
      userId: 1,
      draft: baseDraft({ title: "Juice", amountCents: 440 }),
    })).resolves.toBe(9);
    expect(statements).toHaveLength(8);
    for (const statement of [statements[1], statements[5]]) {
      expect(statement).toContain("SET state = 'replaced'");
      expect(statement).toContain("state = 'staged'");
    }
    for (const statement of [statements[2], statements[6]]) {
      expect(statement).toContain("SET state = 'cancelled'");
      expect(statement).toContain("state = 'staged'");
      expect(statement).toContain("claim_expires_at > now()");
      expect(statement).toContain("attempt_token IS DISTINCT FROM");
    }
    for (const statement of [statements[3], statements[7]]) {
      expect(statement).toContain("INSERT INTO ai_chat_drafts");
      expect(statement).toContain("replaced_draft_id");
      expect(statement).not.toContain("ON CONFLICT (conversation_id)");
    }
  });

  it("cancels only its own new draft and restores the one it replaced", async () => {
    const statements = installTransaction([[], [{ id: 9 }], []]);
    await expect(cancelDraftById(9, 4, 1)).resolves.toBe(true);
    expect(statements[1]).toContain("SET state = 'cancelled'");
    expect(statements[1]).toContain("id = ? AND conversation_id = ? AND user_id = ? AND state = 'draft'");
    expect(statements[2]).toContain("SET state = 'draft'");
    expect(statements[2]).toContain("replaced_draft_id");
    expect(statements[2]).toContain("active.state = 'draft'");
  });
});

describe("stored evidence access", () => {
  it("drops evidence links into a group the viewer can no longer read", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          body: "You owe Ben $5.00",
          status: "complete",
          created_at: "2026-12-05T00:00:00Z",
          evidence_links: [{ kind: "expense", label: "Home rent", href: "/groups/9?expense=5", recordId: 5 }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            status: "checked",
            facts: [{
              text: "Home rent in Home: $5.00",
              scope: "record",
              groupId: 9,
              groupName: "Home",
              informational: false,
              evidence: [{ kind: "expense", label: "Home rent", href: "/groups/9?expense=5", recordId: 5, groupId: 9, groupName: "Home" }],
            }],
            unverified: [],
          },
          app_event: null,
          attachments: [],
          proposal_draft_id: null,
          proposal_state: null,
          proposal_draft_json: null,
          proposal_json: null,
          proposal_expense_id: null,
          proposal_superseded: null,
          proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: "7" }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("You owe Ben $5.00");
    expect(page.messages[0].links).toEqual([]);
    expect(page.messages[0].check?.facts?.[0]?.evidence).toEqual([]);
  });

  it("stores the filtered subjects so lost contributing links and person links stay gone on read", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          body: "Ben owes you $5.00 outside groups.",
          status: "complete",
          created_at: "2026-12-05T00:00:00Z",
          evidence_links: [],
          evidence_refs: [{ ref: "payment:566", groupId: null }, { ref: "person:1014", groupId: null }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2,
            subjects: [{
              kind: "balance", id: "b1", person: { id: 1014, name: "Ben" }, scope: "outside_groups",
              group: null, currency: "USD", direction: "owes_you", amountCents: 500,
              contributing: [{ kind: "payment", recordId: 566, title: "Payment from Ben", href: "/people/1014?payment=566", amountCents: 500, currency: "USD" }],
              groupBalancesHref: null,
            }],
            hiddenCount: 0,
            unsupported: [],
          },
          app_event: null,
          attachments: [],
          proposal_draft_id: null,
          proposal_state: null,
          proposal_draft_json: null,
          proposal_json: null,
          proposal_expense_id: null,
          proposal_superseded: null,
          proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 1, group_id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    const subject = page.messages[0].check?.subjects?.[0];
    expect(subject).toMatchObject({ kind: "balance", person: { name: "Ben", linkable: false } });
    expect(subject?.kind === "balance" ? subject.contributing : null).toEqual([]);
  });

  it("does not make a departed payer or participant linkable from the message's own refs", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          body: "Dee paid $30.00 in Depart.",
          status: "complete",
          created_at: "2026-12-05T00:00:00Z",
          evidence_links: [],
          reference_refs: undefined,
          evidence_refs: [{ ref: "expense:5", groupId: 7 }, { ref: "person:1061", groupId: null }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2,
            subjects: [{
              kind: "record",
              id: "r5",
              recordKind: "expense",
              recordId: 5,
              title: "Depart dinner",
              date: "2026-12-04",
              group: { id: 7, name: "Depart" },
              currency: "USD",
              amountCents: 3000,
              payer: { id: 1061, name: "Dee" },
              shares: [
                { person: { id: 1061, name: "Dee" }, cents: 1500 },
                { person: { id: 2, name: "Ben" }, cents: 1500 },
              ],
              href: "/groups/7?expense=5",
              receiptHref: null,
            }],
            hiddenCount: 0,
            unsupported: [],
          },
          app_event: null,
          attachments: [],
          proposal_draft_id: null,
          proposal_state: null,
          proposal_draft_json: null,
          proposal_json: null,
          proposal_expense_id: null,
          proposal_superseded: null,
          proposal_saved: null,
        }]);
      }
      if (text.includes("FROM expenses e")) {
        return Promise.resolve([{ id: 5, group_id: 7, group_name: "Depart" }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("FROM users u")) return Promise.resolve([]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    const subject = page.messages[0].check?.subjects?.[0];
    expect(subject).toMatchObject({
      kind: "record",
      payer: { id: 1061, name: "Dee", linkable: false },
      shares: expect.arrayContaining([
        expect.objectContaining({ person: expect.objectContaining({ id: 1061, linkable: false }) }),
      ]),
    });
  });

  it("filters a stored aggregate's records to those still readable", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          body: "Rent and power came to $90.00.",
          status: "complete",
          created_at: "2026-12-05T00:00:00Z",
          evidence_links: [],
          evidence_refs: [{ ref: "expense:5", groupId: 7 }, { ref: "expense:6", groupId: 7 }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2,
            subjects: [{
              kind: "aggregate",
              id: "a1",
              measure: "total_spend",
              payer: null,
              scope: "group",
              group: { id: 7, name: "Eaters" },
              currency: "USD",
              amountCents: 9000,
              count: 2,
              records: [
                { kind: "expense", recordId: 5, title: "Rent", href: "/groups/7?expense=5", amountCents: 5000, currency: "USD" },
                { kind: "expense", recordId: 6, title: "Power", href: "/groups/7?expense=6", amountCents: 4000, currency: "USD" },
              ],
            }],
            hiddenCount: 0,
            unsupported: [],
          },
          app_event: null,
          attachments: [],
          proposal_draft_id: null,
          proposal_state: null,
          proposal_draft_json: null,
          proposal_json: null,
          proposal_expense_id: null,
          proposal_superseded: null,
          proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([{ id: 5, group_id: 7 }]);
      }
      if (text.includes("SELECT id, group_id FROM expenses")) return Promise.resolve([]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    const subject = page.messages[0].check?.subjects?.[0];
    expect(subject).toMatchObject({
      kind: "aggregate",
      group: { id: 7, name: "Eaters" },
      records: [expect.objectContaining({ recordId: 5 })],
    });
  });
});

describe("single-winner finalize", () => {
  const base = {
    conversationId: 4,
    userId: 1,
    userMessageId: 10,
    attemptToken: "11111111-1111-4111-8111-111111111111",
    clientRequestId: "22222222-2222-4222-8222-222222222222",
    body: "answer",
    status: "complete" as const,
  };

  it("inserts the reply first and gates each later write on that insert", async () => {
    const statements = installTransaction([[], [{ id: 22 }], [], [], [], [], []]);
    const outcome = await finalizeAssistantReply({
      ...base, proposalDraftId: 9, sourceRefs: [{ ref: "expense:5", groupId: 7 }],
    });
    expect(outcome).toEqual({ won: true, messageId: 22, replyId: 22 });
    expect(statements).toHaveLength(7);
    expect(statements[0]).toContain("pg_advisory_xact_lock(174831, ?::int)");
    expect(statements[1]).toContain("INSERT INTO ai_chat_messages");
    expect(statements[1]).toContain("ON CONFLICT (conversation_id, client_request_id) WHERE role = 'assistant' AND client_request_id IS NOT NULL");
    expect(statements[1]).toContain("u.claim_expires_at IS NOT NULL AND u.claim_expires_at > now()");
    expect(statements[1]).not.toContain("pg_current_xact_id()");
    expect(statements.join("\n")).not.toContain("EXISTS (SELECT 1 FROM ins)");
    const replaceIndex = statements.findIndex((statement) => statement.includes("SET state = 'replaced'"));
    const cancelIndex = statements.findIndex((statement) => statement.includes("SET state = 'cancelled'"));
    const promoteIndex = statements.findIndex((statement) => statement.includes("SET state = 'draft'"));
    const clearIndex = statements.findIndex((statement) => statement.includes("SET attempt_token = NULL, claim_expires_at = NULL"));
    expect([replaceIndex, cancelIndex, promoteIndex, clearIndex]).toEqual([2, 3, 4, 5]);
    expect(replaceIndex).toBeLessThan(promoteIndex);
    for (const statement of statements.slice(2, 6)) {
      expect(statement).toContain("m.role = 'assistant'");
      expect(statement).toContain("m.client_request_id IS NOT DISTINCT FROM ?::uuid");
      expect(statement).toContain("m.xmin = pg_current_xact_id()::xid");
    }
    expect(statements[4]).toContain("d.attempt_token IS NOT DISTINCT FROM ?::uuid");
    expect(statements[4]).toContain("receipt_message_id");
    expect(statements.filter((statement) => statement.includes("SET state = 'draft'"))).toHaveLength(1);
    expect(statements.filter((statement) => statement.includes("SET attempt_token = NULL, claim_expires_at = NULL"))).toHaveLength(1);
  });

  it("keeps every later write gated when the insert loses", async () => {
    const statements = installTransaction([[], [], [], [], [], [], [{ id: 99 }]]);
    const outcome = await finalizeAssistantReply({ ...base, proposalDraftId: 9 });
    expect(outcome).toEqual({ won: false, messageId: null, replyId: 99 });
    expect(statements).toHaveLength(7);
    expect(statements[1]).toContain("INSERT INTO ai_chat_messages");
    for (const statement of statements.slice(2, 6)) {
      expect(statement).toContain("m.xmin = pg_current_xact_id()::xid");
    }
  });

  it("has exactly one winner when two attempts with different tokens share an id", async () => {
    let call = 0;
    db.transaction.mockImplementation(async (fn: (tx: Tx) => Promise<unknown>[]) => {
      call++;
      const queue = call === 1
        ? [[], [{ id: 22 }], [], [], [], [], []]
        : [[], [], [], [], [], [], [{ id: 22 }]];
      const tx: Tx = () => Promise.resolve(queue.shift() ?? []);
      return Promise.all(fn(tx));
    });
    const first = await finalizeAssistantReply({
      ...base,
      attemptToken: "11111111-1111-4111-8111-111111111111",
      proposalDraftId: 9,
    });
    const second = await finalizeAssistantReply({
      ...base,
      attemptToken: "33333333-3333-4333-8333-333333333333",
      proposalDraftId: 9,
    });
    expect(first).toEqual({ won: true, messageId: 22, replyId: 22 });
    expect(second).toEqual({ won: false, messageId: null, replyId: 22 });
    expect([first.won, second.won].filter(Boolean)).toHaveLength(1);
    expect([first.replyId, second.replyId]).toEqual([22, 22]);
  });
});

describe("claim lifecycle", () => {
  it("claims with an attempt token and reports a live retry as running", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 10, body: "coffee", attempt_token: "11111111-1111-4111-8111-111111111111",
      claim_expires: "2026-12-06T00:01:00.000Z",
    }]);
    const claim = await claimUserMessage({
      conversationId: 4, body: "coffee",
      clientRequestId: "22222222-2222-4222-8222-222222222222",
      attemptToken: "11111111-1111-4111-8111-111111111111",
    });
    expect(claim).toMatchObject({ claimed: true, requestState: "running" });
    expect((db.sql.mock.calls[0][0] as TemplateStringsArray).join("?")).toContain("claim_expires_at <= now()");
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([{
      id: 10, body: "coffee", attempt_token: "11111111-1111-4111-8111-111111111111",
      claim_expires: "2026-12-06T00:01:00.000Z", retry_after_ms: 2000, answered: false,
    }]);
    const retry = await claimUserMessage({
      conversationId: 4, body: "coffee",
      clientRequestId: "22222222-2222-4222-8222-222222222222",
      attemptToken: "33333333-3333-4333-8333-333333333333",
    });
    expect(retry).toMatchObject({ claimed: false, requestState: "running", retryAfterMs: 2000 });
  });

  it("reports an expired claim without a reply as unfinished", async () => {
    db.sql.mockResolvedValueOnce([]);
    db.sql.mockResolvedValueOnce([{
      id: 10, body: "coffee", attempt_token: "11111111-1111-4111-8111-111111111111",
      claim_expires: "2026-12-06T00:01:00.000Z", retry_after_ms: 0, answered: false,
    }]);
    const claim = await claimUserMessage({
      conversationId: 4, body: "coffee",
      clientRequestId: "22222222-2222-4222-8222-222222222222",
      attemptToken: "33333333-3333-4333-8333-333333333333",
    });
    expect(claim).toMatchObject({ claimed: false, requestState: "unfinished" });
  });
});


describe("aggregate contributor refs", () => {
  it("counts every record an aggregate sums, including capped display rows", () => {
    const refs = Array.from({ length: 55 }, (_, index) => `expense:${index + 1}`);
    const contributors = sourceContributorKeys({
      version: 2,
      subjects: [{
        kind: "aggregate", id: "a55", measure: "total_spend", payer: null, scope: "all", group: null,
        currency: "USD", amountCents: 7040, count: 55, records: [], recordRefs: refs,
      }],
    });
    expect(contributors.size).toBe(55);
    expect(contributors.has("expense:55")).toBe(true);
  });
});

describe("typed fact history and reload", () => {
  const subject = (id: number) => ({
    kind: "record" as const, id: `r${id}`, recordKind: "expense", recordId: id,
    title: "Harbor Lights Diner", date: "2026-12-04", group: { id: 7, name: "Eaters" },
    currency: "USD", amountCents: 4637, payer: { id: 1, name: "Mia" },
    shares: [{ person: { id: 1, name: "Mia" }, cents: 4637 }],
    href: `/groups/7?expense=${id}`, receiptHref: null,
  });

  it("drops a stored fact on reload after access loss", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "Harbor Lights Diner, $46.37, paid by Mia",
          status: "complete", created_at: "2026-12-05T00:00:00Z", evidence_links: [],
          evidence_refs: [{ ref: "expense:1", groupId: 7 }, { ref: "expense:2", groupId: 7 }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: { version: 2, subjects: [subject(1), { ...subject(2), title: "Second place" }], hiddenCount: 0, unsupported: [], explanation: "Here are the records.", coverageNote: "\n\n2 of 3 records shown." },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("FROM expenses e")) return Promise.resolve([{ id: 1, group_id: 7, group_name: "Eaters" }]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].check?.subjects).toHaveLength(1);
    expect(page.messages[0].check?.subjects?.[0]).toMatchObject({ recordId: 1 });
    expect(page.messages[0].body).toContain("Harbor Lights Diner, $46.37, paid by Mia");
    expect(page.messages[0].body).not.toContain("Second place");
    expect(page.messages[0].body).not.toContain("Here are the records.");
    expect(page.messages[0].body).toContain("2 of 3 records shown.");
  });

  it("keeps empty-explanation share text identical on reload and in model history", async () => {
    const row = {
      id: 10, role: "assistant", body: "stale", status: "complete", created_at: "2026-12-05T00:00:00Z",
      evidence_links: [], evidence_refs: [{ ref: "expense:1", groupId: 7 }],
      source_refs: [{ ref: "group:7", groupId: 7 }],
      ledger_check: { version: 2, subjects: [subject(1)], hiddenCount: 0, unsupported: [], explanation: "" },
      app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
      proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
      proposal_superseded: null, proposal_saved: null,
    };
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role") || text.includes("SELECT m.role")) return Promise.resolve([row]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 1, group_id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    const expected = "Harbor Lights Diner, $46.37, paid by Mia · Dec 4, Eaters; your share $46.37";
    expect(page.messages[0].body).toBe(expected);
    expect(window[0].ledgerFacts).toEqual([expected]);
    expect(page.messages[0].body).not.toContain("Amounts are shown from your ledger.");
  });

  it("keeps an authorized comment detail the same live, on reload and in history", async () => {
    const comment = {
      kind: "record" as const, id: "c5", recordKind: "comment", recordId: 5, title: "Comment on Harbor Lights Diner",
      date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "", amountCents: 0,
      payer: null, shares: [], href: "/groups/7?expense=1&comment=5", receiptHref: null,
      detail: "Bob commented on Harbor Lights Diner on Dec 4: \"tacos were great\"",
    };
    const row = {
      id: 10, role: "assistant", body: "stale", status: "complete", created_at: "2026-12-05T00:00:00Z",
      evidence_links: [], evidence_refs: [{ ref: "expense:1", groupId: 7 }, { ref: "comment:5", groupId: 7 }],
      source_refs: [{ ref: "group:7", groupId: 7 }],
      ledger_check: { version: 2, subjects: [subject(1), comment], hiddenCount: 0, unsupported: [], explanation: "" },
      app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
      proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
      proposal_superseded: null, proposal_saved: null,
    };
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role") || text.includes("SELECT m.role")) return Promise.resolve([row]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 1, group_id: 7 }]);
      if (text.includes("SELECT ec.id, e.group_id FROM expense_comments ec")) return Promise.resolve([{ id: 5, group_id: 7 }]);
      return Promise.resolve([]);
    });
    const expected = "Harbor Lights Diner, $46.37, paid by Mia · Dec 4, Eaters; your share $46.37\nBob commented on Harbor Lights Diner on Dec 4: \"tacos were great\"";
    const page = await loadConversationMessages(4, 7, 1, 50);
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    expect(page.messages[0].body).toBe(expected);
    expect(window[0].ledgerFacts).toEqual(expected.split("\n"));
    expect(page.messages[0].body).not.toContain("$0.00");
  });

  it("sends stored facts to the model as server-written sentences", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.role")) {
        return Promise.resolve([{
          role: "assistant", body: "Harbor Lights Diner, $46.37, paid by Mia",
          status: "complete", source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: { version: 2, subjects: [subject(1)], hiddenCount: 0, unsupported: [], explanation: "Here are the records.", coverageNote: "Coverage note." },
          evidence_links: [], app_event: null, proposal_draft_id: null,
          proposal_state: null, proposal_draft_json: null, proposal_json: null,
          proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 1, group_id: 7 }]);
      return Promise.resolve([]);
    });
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    expect(window[0].ledgerFacts).toEqual(["Harbor Lights Diner, $46.37, paid by Mia · Dec 4, Eaters; your share $46.37"]);
    expect(window[0].ledgerExplanation).toBe("Here are the records.\nCoverage note.");
  });
});

describe("what-if fact history", () => {
  it("presents stored hypothetical facts as what-if, never as current", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.role")) {
        return Promise.resolve([{
          role: "assistant", body: "What-if: Bob would owe you $12.00 in Eaters · not in your ledger",
          status: "complete", source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: { version: 2, hiddenCount: 0, unsupported: [], explanation: "", subjects: [{
            kind: "balance", id: "bh", person: { id: 2, name: "Bob" }, scope: "group",
            group: { id: 7, name: "Eaters" }, currency: "USD", direction: "owes_you",
            amountCents: 1200, contributing: [], groupBalancesHref: null, hypothetical: true,
          }] },
          evidence_links: [], app_event: null, proposal_draft_id: null,
          proposal_state: null, proposal_draft_json: null, proposal_json: null,
          proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    expect(window[0].ledgerFacts).toEqual(["What-if: Bob would owe you $12.00 in Eaters · not in your ledger"]);
    expect(String(window[0].ledgerFacts)).not.toContain("Bob owes you");
  });
});

describe("cited fact placement on reload", () => {
  it("re-renders cited sentences in place from the stored explanation", async () => {
    const balance = {
      kind: "balance" as const, id: "b1", person: { id: 2, name: "Bob" },
      scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
      direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: null,
    };
    const lunch = {
      kind: "record" as const, id: "r11", recordKind: "expense", recordId: 11, title: "Lunch",
      date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=11", receiptHref: null,
    };
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "stale", status: "complete", created_at: "2026-12-05T00:00:00Z",
          evidence_links: [], evidence_refs: [{ ref: "expense:11", groupId: 7 }],
          source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2, subjects: [balance, lunch], hiddenCount: 0, unsupported: [],
            explanation: "Here is where you stand. [[b1]] That comes from [[expense:11]].",
          },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("FROM expenses e")) return Promise.resolve([{ id: 11, group_id: 7, group_name: "Eaters" }]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toContain("You owe Bob $35.00 in Eaters");
    expect(page.messages[0].body).toContain("Lunch, $35.00, paid by Mia");
  });
});

describe("structured answer reload", () => {
  const subject = {
    kind: "balance" as const, id: "b1", person: { id: 2, name: "Bob" },
    scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
    direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: null,
  };
  const check = {
    version: 2, subjects: [subject], hiddenCount: 0, unsupported: [],
    answer: {
      note: "Here is the picture.",
      facts: [
        { subjectId: "b1", text: "You owe Bob $35.00 in Eaters." },
        { subjectId: "b1", text: "Lunch on Dec 3: $35.00" },
        { subjectId: "b1", text: "What-if: you would owe Bob $12.00 in Eaters · not in your ledger." },
      ],
      hiddenCount: 0,
    },
    coverageNote: "\n\nCoverage note.",
  };

  it("renders exactly the stored structured note and facts, including the coverage note", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "stale text", status: "complete", created_at: "2026-12-05T00:00:00Z",
          evidence_links: [], evidence_refs: [{ ref: "group:7", groupId: 7 }], source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: check, app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("Here is the picture.\n\nYou owe Bob $35.00 in Eaters.\nLunch on Dec 3: $35.00\nWhat-if: you would owe Bob $12.00 in Eaters · not in your ledger.\n\nCoverage note.");
  });

  it("sends the stored note and facts separately to the model", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.role")) {
        return Promise.resolve([{
          role: "assistant", body: "stale", status: "complete", source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: check, evidence_links: [], app_event: null, proposal_draft_id: null,
          proposal_state: null, proposal_draft_json: null, proposal_json: null,
          proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    expect(window[0].ledgerFacts).toEqual([
      "You owe Bob $35.00 in Eaters.",
      "Lunch on Dec 3: $35.00",
      "What-if: you would owe Bob $12.00 in Eaters · not in your ledger.",
    ]);
    expect(window[0].ledgerExplanation).toBe("Here is the picture.\nCoverage note.");
  });
});

describe("answers saved before structured facts", () => {
  const row = {
    id: 10, role: "assistant", body: "Old saved text $5.00", status: "complete", created_at: "2026-12-05T00:00:00Z",
    evidence_links: [], evidence_refs: [], source_refs: [{ ref: "group:7", groupId: 7 }],
    ledger_check: { version: 2, subjects: [{
      kind: "record", id: "r5", recordKind: "expense", recordId: 5, title: "Old", date: "2026-12-01",
      group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 500,
      payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=5", receiptHref: null,
    }], hiddenCount: 0, unsupported: [] },
    app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
    proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
    proposal_superseded: null, proposal_saved: null,
  };

  it("keeps the stored old answer text instead of inventing an explanation", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) return Promise.resolve([row]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("Old saved text $5.00");
  });

  it("marks the old answer as not ledger data in history", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.role")) return Promise.resolve([row]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const window = await loadRouterWindow(4, null, 20, 10, 1, 7);
    expect(window[0].ledgerFacts).toBeUndefined();
    expect(window[0].body).toBe("Old saved text $5.00");
  });
});

describe("draft amount reload", () => {
  it("keeps the typed draft amount after reload", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "Here is a draft for Coffee at $18.50.", status: "complete",
          created_at: "2026-12-05T00:00:00Z", evidence_links: [], evidence_refs: [], source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2, subjects: [], hiddenCount: 0, unsupported: [],
            explanation: "Here is a draft for Coffee at $18.50.",
            draftAmount: { amountCents: 1850, currency: "USD" },
          },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe("Here is a draft for Coffee at $18.50.");
  });

  it("keeps receipt line items after reload when the receipt turn proposed a draft", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "stale", status: "complete",
          created_at: "2026-12-05T00:00:00Z", evidence_links: [], evidence_refs: [], source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2, subjects: [], hiddenCount: 0, unsupported: [],
            explanation: "Harbor Lights Diner\nLine items:\n- Tacos $12.00\n- Coffee $3.50\nTotal $16.74",
            draftAmount: { amountCents: 1674, currency: "USD" },
            receiptRead: true,
          },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toContain("Tacos $12.00");
    expect(page.messages[0].body).toContain("Coffee $3.50");
    expect(page.messages[0].body).toContain("Total $16.74");
    expect(page.messages[0].body).not.toContain("The amount was not shown because it was not read from the ledger.");
  });

  it("still strips unseen money after reload for a text-only draft turn", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "stale", status: "complete",
          created_at: "2026-12-05T00:00:00Z", evidence_links: [], evidence_refs: [], source_refs: [{ ref: "group:7", groupId: 7 }],
          ledger_check: {
            version: 2, subjects: [], hiddenCount: 0, unsupported: [],
            explanation: "Here is a draft for Coffee at $18.50. A mystery charge of $95.00 was not read.",
            draftAmount: { amountCents: 1850, currency: "USD" },
          },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toContain("$18.50");
    expect(page.messages[0].body).not.toContain("$95.00");
  });
});

describe("receipt answer reload parity", () => {
  const row = (ledgerCheck: Record<string, unknown>) => ({
    id: 10, role: "assistant", body: "stale", status: "complete", created_at: "2026-12-05T00:00:00Z",
    evidence_links: [], evidence_refs: [], source_refs: [{ ref: "group:7", groupId: 7 }],
    ledger_check: ledgerCheck,
    app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
    proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
    proposal_superseded: null, proposal_saved: null,
  });
  const mockRows = (entry: ReturnType<typeof row>) => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) return Promise.resolve([entry]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
  };

  it("reloads a pure printed receipt answer exactly", async () => {
    const note = "Harbor Lights Diner\n- Tacos $12.00\n- Coffee $3.50\nTotal $16.74";
    mockRows(row({
      version: 2, subjects: [], hiddenCount: 0, unsupported: [],
      answer: { note, facts: [], hiddenCount: 0 },
      receiptRead: true,
    }));
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(note);
  });

  it("reloads printed receipt lines beside verified ledger facts", async () => {
    const note = "Printed receipt:\n- Tacos $12.00\nTotal $16.74";
    const fact = "You owe Bob $35.00 in Eaters.";
    mockRows(row({
      version: 2,
      subjects: [{
        kind: "balance", id: "b1", person: { id: 2, name: "Bob" }, scope: "group",
        group: { id: 7, name: "Eaters" }, currency: "USD", direction: "you_owe",
        amountCents: 3500, contributing: [], groupBalancesHref: null,
      }],
      hiddenCount: 0, unsupported: [],
      answer: { note, facts: [{ subjectId: "b1", text: fact }], hiddenCount: 0 },
      receiptRead: true,
    }));
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].body).toBe(`${note}\n\n${fact}`);
  });
});

describe("batched router window and viewer display evidence", () => {
  it("batches all 10 assistant turns and their subjects into one read-only access transaction in loadRouterWindow", async () => {
    const rows = Array.from({ length: 10 }, (_, index) => {
      const id = 20 - index;
      const expId = 100 + index;
      return {
        id,
        role: "assistant",
        body: `Turn ${index + 1}`,
        status: "complete",
        source_refs: [{ ref: "group:7", groupId: 7 }, { ref: `expense:${expId}`, groupId: 7 }],
        evidence_links: [],
        ledger_check: {
          version: 2,
          subjects: [{
            kind: "record",
            id: `r${expId}`,
            recordKind: "expense",
            recordId: expId,
            title: `Dinner ${index + 1}`,
            date: "2026-12-04",
            group: { id: 7, name: "Eaters" },
            currency: "USD",
            amountCents: 2000,
            payer: { id: 1, name: "Mia", linkable: false },
            shares: [{ person: { id: 1, name: "Mia", linkable: false }, cents: 1000 }],
            href: `/groups/7?expense=${expId}`,
            receiptHref: null,
          }],
          hiddenCount: 0,
          unsupported: [],
          explanation: "",
        },
        app_event: null,
        has_receipt: false,
        proposal_draft_id: null,
        proposal_state: null,
        proposal_draft_json: null,
        proposal_json: null,
        proposal_expense_id: null,
        proposal_receipt_message_id: null,
        proposal_superseded: null,
        proposal_saved: null,
      };
    });
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.role")) return Promise.resolve(rows);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve(Array.from({ length: 10 }, (_, i) => ({ id: 100 + i, group_id: 7 })));
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const window = await loadRouterWindow(4, null, 30, 10, 1, 7);
    expect(window).toHaveLength(10);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.transaction.mock.calls[0][1]).toEqual({ readOnly: true });
    expect(window[0].ledgerFacts?.[0]).toContain("Dinner 10, $20.00, paid by Mia");
  });

  it("skips querying users when display evidence only references the viewer's own person ref", async () => {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT m.id, m.role")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "Dinner", status: "complete", created_at: "2026-12-05T00:00:00Z",
          evidence_links: [], evidence_refs: [{ ref: "expense:5", groupId: 7 }],
          source_refs: [{ ref: "group:7", groupId: 7 }, { ref: "expense:5", groupId: 7 }],
          ledger_check: {
            version: 2,
            subjects: [{
              kind: "record", id: "r5", recordKind: "expense", recordId: 5, title: "Dinner",
              date: "2026-12-04", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 2000,
              payer: { id: 1, name: "Mia", linkable: false },
              shares: [{ person: { id: 1, name: "Mia", linkable: false }, cents: 2000 }],
              href: "/groups/7?expense=5", receiptHref: null,
            }],
            hiddenCount: 0, unsupported: [], explanation: "",
          },
          app_event: null, attachments: [], proposal_draft_id: null, proposal_state: null,
          proposal_draft_json: null, proposal_json: null, proposal_expense_id: null,
          proposal_superseded: null, proposal_saved: null,
        }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 5, group_id: 7 }]);
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].check?.subjects).toHaveLength(1);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    const statements = db.sql.mock.calls.map((call) => (call[0] as TemplateStringsArray).join("?"));
    expect(statements.some((s) => s.includes("FROM users u"))).toBe(false);
  });
});
