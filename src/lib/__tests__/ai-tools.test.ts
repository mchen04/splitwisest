import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  Object.assign(sql, { transaction });
  return {
    sql,
    transaction,
    parseDraftInput: vi.fn(),
    saveActiveDraft: vi.fn(),
    loadActiveDraft: vi.fn(),
    cancelDraftById: vi.fn(),
    friendObligations: vi.fn(),
    computeCanonicalDebtTrace: vi.fn(),
  };
});

vi.mock("../db", () => ({ sql: mocks.sql }));
vi.mock("../ai-expense-chat", () => ({
  parseDraftInput: mocks.parseDraftInput,
  saveActiveDraft: mocks.saveActiveDraft,
  loadActiveDraft: mocks.loadActiveDraft,
  cancelDraftById: mocks.cancelDraftById,
}));
vi.mock("../balances", () => ({ friendObligations: mocks.friendObligations }));
vi.mock("../ai-debt-explanation", () => ({ computeCanonicalDebtTrace: mocks.computeCanonicalDebtTrace }));
vi.mock("../ai-answer-links", async (original) => {
  const real = await original<typeof import("../ai-answer-links")>();
  return { ...real, sourceRefsAccessible: vi.fn(async () => true) };
});

import { collectOutcomeRefs, collectOutcomeSourceRefs, executeTool, hydrateSelectedSubjects, validateToolArgs, type ToolContext } from "../ai-tools";
import { mergeMessageLinks, namedRecordLinks, renderAnswerMarkers, sourceRefsAccessible } from "../ai-answer-links";

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  const userText = overrides.userText ?? "I paid $20 for dinner, split with Ben";
  return {
    viewerId: 1,
    groupId: 7,
    groupName: "Eaters",
    groupCurrency: "USD",
    conversationId: 4,
    memberIds: new Set([1, 2, 3]),
    memberNames: new Map([[1, "Mia"], [2, "Ben"], [3, "Cat"]]),
    categoryIds: new Set([5]),
    timeZone: "UTC",
    userText,
    currentMessage: userText,
    recheckAccess: vi.fn(async () => {}),
    getTurnSourceRefs: () => [],
    ...overrides,
  };
}

function expenseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    group_id: 7,
    group_name: "Eaters",
    title: "Dinner",
    amount_cents: 2000,
    currency: "USD",
    converted_cents: 2000,
    date: "2026-12-04",
    payer_id: 1,
    payer_name: "Mia",
    split_method: "equal",
    notes: "",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sql.mockReset();
  mocks.sql.mockResolvedValue([]);
  mocks.transaction.mockReset();
  mocks.transaction.mockImplementation(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(mocks.sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  mocks.parseDraftInput.mockImplementation((raw: unknown) => raw);
  mocks.saveActiveDraft.mockResolvedValue(9);
  mocks.loadActiveDraft.mockResolvedValue(null);
  vi.mocked(sourceRefsAccessible).mockResolvedValue(true);
});

describe("tool argument validation", () => {
  it("drops caller-supplied identity fields and cannot be told to act as another user", () => {
    const args = validateToolArgs("search_records", JSON.stringify({ query: "dinner", viewerId: 99, groupId: 7 }));
    expect(args).toEqual({ query: "dinner", kind: "all", groupId: 7, limit: 50 });
  });

  it("returns a validation result instead of throwing into the route", async () => {
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ from: "not-a-date" }));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toBeTruthy();
  });

  it("rejects malformed JSON without crashing", async () => {
    const outcome = await executeTool(context(), "get_record", "{not json");
    expect(outcome).toMatchObject({ ok: false, rowCount: 0 });
    expect(outcome.error).toContain("valid JSON");
  });

  it("returns a generic lookup failure for unexpected errors and logs the detail only on the server", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.sql.mockRejectedValueOnce(new Error("secret database detail"));
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense" }));
    expect(outcome).toMatchObject({ ok: false, rowCount: 0, error: "The lookup failed." });
    expect(JSON.stringify(outcome.result)).not.toContain("secret database detail");
    expect(errorSpy).toHaveBeenCalledWith("AI tool failed:", expect.stringContaining("secret database detail"));
    errorSpy.mockRestore();
  });
});

describe("tool outcome dependencies", () => {
  it("keeps named citation labels while collecting every nested group for source refs", () => {
    const outcome = {
      ok: true,
      result: {
        owes: [{ personId: 6, amountCents: 3383, items: [{ groupId: 2, netCents: 3383 }] }],
        groupNets: [{ groupId: 7, netCents: 0 }],
        refs: [{ ref: "person:6", label: "Ben", groupId: null }],
      },
      refs: [
        { ref: "person:6", kind: "person" as const, label: "Ben", href: "/people/6", recordId: 6, groupId: null },
        { ref: "group:2", kind: "group" as const, label: "Home", href: "/groups/2?tab=balances", recordId: 2, groupId: 2 },
      ],
      rowCount: 2,
      error: null,
    };
    expect(collectOutcomeRefs(outcome).map((ref) => ref.label)).toEqual(["Ben", "Home"]);
    expect(collectOutcomeSourceRefs(outcome)).toEqual(expect.arrayContaining([
      { ref: "person:6", groupId: null },
      { ref: "group:2", groupId: 2 },
      { ref: "group:7", groupId: 7 },
    ]));
  });
});

describe("read tool access", () => {
  it("searches only expenses in groups where the viewer is a member now", async () => {
    mocks.sql.mockResolvedValueOnce([expenseRow()]);
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ query: "dinner", kind: "expense" }));
    expect(outcome.ok).toBe(true);
    expect(outcome.rowCount).toBe(1);
    expect(outcome.refs.map((ref) => ref.ref)).toEqual(["expense:5"]);
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("EXISTS (SELECT 1 FROM group_members me WHERE me.group_id = e.group_id AND me.user_id =");
    expect(mocks.sql.mock.calls[0].slice(1)).toContain(1);
    expect(mocks.sql.mock.calls[0].slice(1)).not.toContain(99);
  });

  it("returns nothing for a nonmember because the access join filters the row out", async () => {
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context({ viewerId: 99 }), "search_records", JSON.stringify({ kind: "expense" }));
    expect(outcome.ok).toBe(true);
    expect(outcome.rowCount).toBe(0);
    expect(outcome.refs).toEqual([]);
    expect((mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?")).toContain("me.user_id =");
  });

  it("filters search by person, date and amount inside the same query", async () => {
    mocks.sql.mockResolvedValueOnce([]);
    await executeTool(context(), "search_records", JSON.stringify({
      kind: "expense", personId: 2, from: "2026-01-01", to: "2026-12-31", minAmountCents: 100, maxAmountCents: 5000,
    }));
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("expense_shares");
    expect(statement).toContain("e.expense_date >=");
    expect(statement).toContain("e.amount_cents >=");
    expect(mocks.sql.mock.calls[0].slice(1)).toEqual(expect.arrayContaining([2, "2026-01-01", "2026-12-31", 100, 5000]));
  });

  it("will not fetch an expense from a group the viewer cannot read", async () => {
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "expense:5" }));
    expect(outcome).toMatchObject({ ok: false, rowCount: 0, refs: [] });
    expect(outcome.error).toContain("not accessible");
    expect(mocks.sql).toHaveBeenCalledTimes(1);
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("group_members gm ON gm.group_id = e.group_id AND gm.user_id =");
  });

  it("returns a full expense with shares, items, receipts, comments and bounded edits", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 5, group_id: 7, group_name: "Eaters", title: "Dinner", amount_cents: 2000,
      currency: "USD", converted_cents: 2000, unit_id: null, unit_name: null, date: "2026-12-04",
      payer_id: 1, payer_name: "Mia", category_id: null, category_name: null, notes: "pizza",
      split_method: "equal", itemized_tax_cents: 0, itemized_tip_cents: 0, updated_at: "x",
    }]);
    mocks.sql.mockResolvedValueOnce([{ user_id: 1, display_name: "Mia", share_cents: 1000, raw_input: null }]);
    mocks.sql.mockResolvedValueOnce([{ id: 1, name: "Pizza", amount_cents: 2000, participant_ids: [1, 2] }]);
    mocks.sql.mockResolvedValueOnce([{ id: 8, filename: "receipt.png", mime: "image/png" }]);
    mocks.sql.mockResolvedValueOnce([{ id: 3, author_id: 2, display_name: "Ben", body: "yum", created_at: "x" }]);
    mocks.sql.mockResolvedValueOnce([{
      id: 2, actor_id: 1, display_name: "Mia", created_at: "x",
      data: { changes: [{ field: "amountCents", from: 1000, to: 2000 }] },
    }]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "expense:5" }));
    expect(outcome.ok).toBe(true);
    const record = (outcome.result as { record: Record<string, unknown> }).record;
    expect(record).toMatchObject({ title: "Dinner", amountCents: 2000, notes: "pizza" });
    expect(record.shares).toHaveLength(1);
    expect(record.items).toHaveLength(1);
    expect(record.attachments).toEqual([{ id: 8, filename: "receipt.png", mime: "image/png" }]);
    expect(record.comments).toHaveLength(1);
    expect(record.edits).toHaveLength(1);
    expect(outcome.refs.map((ref) => ref.ref)).toEqual(["expense:5", "group:7"]);
  });

  it("emits one record subject with every stored share", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 5, group_id: 7, group_name: "Eaters", title: "Harbor Lights Diner", amount_cents: 4637,
      currency: "USD", converted_cents: 4637, unit_id: null, unit_name: null, date: "2026-12-04",
      payer_id: 1, payer_name: "Mia", category_id: null, category_name: null,
      notes: "subtotal 42.75, tax 3.63, total 46.38", split_method: "exact",
      itemized_tax_cents: 0, itemized_tip_cents: 0, updated_at: "x",
    }]);
    mocks.sql.mockResolvedValueOnce([
      { user_id: 1, display_name: "Mia", share_cents: 1546, raw_input: null },
      { user_id: 2, display_name: "Ben", share_cents: 1546, raw_input: null },
      { user_id: 3, display_name: "Cat", share_cents: 1545, raw_input: null },
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "expense:5" }));
    expect(outcome.ok).toBe(true);
    const record = (outcome.subjects ?? []).find((subject) => subject.kind === "record");
    expect(record).toMatchObject({
      kind: "record",
      recordKind: "expense",
      recordId: 5,
      title: "Harbor Lights Diner",
      amountCents: 4637,
      currency: "USD",
      payer: expect.objectContaining({ id: 1, name: "Mia" }),
    });
    expect(record && record.kind === "record" ? record.shares : []).toEqual([
      expect.objectContaining({ cents: 1546, person: expect.objectContaining({ id: 1, name: "Mia" }) }),
      expect.objectContaining({ cents: 1546, person: expect.objectContaining({ id: 2, name: "Ben" }) }),
      expect.objectContaining({ cents: 1545, person: expect.objectContaining({ id: 3, name: "Cat" }) }),
    ]);
  });

  it("reports the viewer's balances per person, group and currency", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: -700 }]],
      [3, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: 200 }]],
    ]));
    mocks.sql.mockResolvedValueOnce([{ id: 2, display_name: "Ben" }, { id: 3, display_name: "Cat" }]);
    mocks.sql.mockResolvedValueOnce([{ id: 7, name: "Eaters", currency: "USD", net_cents: -500 }]);
    const outcome = await executeTool(context(), "get_balances", "{}");
    expect(outcome.ok).toBe(true);
    const result = outcome.result as Record<string, unknown>;
    expect(result.groupObligations).toEqual([
      expect.objectContaining({ personId: 2, amountCents: 700, currency: "USD", groupId: 7, direction: "you_owe" }),
      expect.objectContaining({ personId: 3, amountCents: 200, currency: "USD", groupId: 7, direction: "owes_you" }),
    ]);
    expect(result.groupNets).toEqual([{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: -500 }]);
  });

  it("reports group obligations, totals and informational cross-group nets without cancelling opposite groups", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [
        { groupId: 7, groupName: "Eaters", currency: "USD", netCents: 3834 },
        { groupId: 8, groupName: "Home", currency: "USD", netCents: -4499 },
      ]],
      [3, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: 200 }]],
      [5, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: -50, kind: "unit", unitId: 3, unitName: "Coffee" }]],
    ]));
    mocks.sql.mockResolvedValueOnce([
      { id: 2, display_name: "Ben" },
      { id: 3, display_name: "Cat" },
      { id: 5, display_name: "Finn" },
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_balances", "{}");
    expect(outcome.ok).toBe(true);
    const result = outcome.result as Record<string, unknown>;
    expect(result.totals).toEqual({
      youOwe: [{ currency: "USD", amountCents: 4499, peopleCount: 1 }],
      owedToYou: [{ currency: "USD", amountCents: 4034, peopleCount: 2 }],
    });
    expect(result.groupObligations).toEqual([
      expect.objectContaining({ personId: 2, groupId: 7, direction: "owes_you", amountCents: 3834 }),
      expect.objectContaining({ personId: 3, groupId: 7, direction: "owes_you", amountCents: 200 }),
      expect.objectContaining({ personId: 2, groupId: 8, direction: "you_owe", amountCents: 4499 }),
    ]);
    expect(result.acrossGroups).toEqual(expect.arrayContaining([
      expect.objectContaining({
        personId: 2,
        currency: "USD",
        netCents: -665,
        direction: "you_owe",
        informationalOnly: true,
      }),
      expect.objectContaining({ personId: 3, netCents: 200, direction: "owes_you", informationalOnly: true }),
    ]));
    expect(result.unitObligations).toEqual([
      expect.objectContaining({ personId: 5, netCents: -50, unitName: "Coffee", direction: "you_owe" }),
    ]);
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "balance", amountCents: 4499, direction: "you_owe", group: expect.objectContaining({ id: 8 }) }),
    ]));
  });

  it("dispatches the ledger trace for a person", async () => {
    mocks.computeCanonicalDebtTrace.mockResolvedValue({
      viewerId: 1, counterpartyId: 2, counterpartyName: "Ben", groups: [], directPayments: [],
    });
    const outcome = await executeTool(context(), "explain_ledger", JSON.stringify({ personId: 2 }));
    expect(mocks.computeCanonicalDebtTrace).toHaveBeenCalledWith({ viewerId: 1, counterpartyId: 2, groupId: null });
    expect(outcome.refs.map((ref) => ref.ref)).toEqual(["person:2"]);
  });
});

describe("draft tool", () => {
  const draft = {
    title: "Dinner",
    amountCents: 2000,
    currency: "USD",
    date: "2026-12-04",
    payerId: 1,
    categoryId: null,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }],
  };

  it("saves only an editable draft and returns preview shares", async () => {
    const outcome = await executeTool(context({ userText: "I paid $20 for dinner, split with Ben" }), "propose_expense_draft", JSON.stringify(draft));
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledWith({
      conversationId: 4,
      groupId: 7,
      userId: 1,
      draft,
      sourceRefs: [{ ref: "group:7", groupId: 7 }],
      attemptToken: null,
    });
    expect(mocks.sql).toHaveBeenCalledTimes(1);
    const result = outcome.result as { preview: { computedShares: { userId: number; shareCents: number }[] } };
    expect(result.preview.computedShares).toEqual([
      { userId: 1, displayName: "Mia", shareCents: 1000 },
      { userId: 2, displayName: "Ben", shareCents: 1000 },
    ]);
  });

  it("returns the validation error and saves nothing when the draft is invalid", async () => {
    const { DomainError } = await import("../errors");
    mocks.parseDraftInput.mockImplementationOnce(() => {
      throw new DomainError("Please confirm the exact numbers: the payer is not in this group.");
    });
    const outcome = await executeTool(context(), "propose_expense_draft", JSON.stringify(draft));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("payer is not in this group");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("stores the group and every record the server made available this turn", async () => {
    const outcome = await executeTool(
      context({ getTurnSourceRefs: () => [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
        { ref: "expense:12", groupId: 7 },
      ] }),
      "propose_expense_draft",
      JSON.stringify({ ...draft, sourceRefs: ["expense:11"] })
    );
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledWith(expect.objectContaining({
      sourceRefs: [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
        { ref: "expense:12", groupId: 7 },
      ],
    }));
  });

  it("hides the draft when an uncited but observed record becomes unreadable", async () => {
    vi.mocked(sourceRefsAccessible).mockImplementation(async (refs) => !refs.some((ref) => ref.ref === "expense:12"));
    const outcome = await executeTool(
      context({ getTurnSourceRefs: () => [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
        { ref: "expense:12", groupId: 7 },
      ] }),
      "propose_expense_draft",
      JSON.stringify({ ...draft, sourceRefs: ["expense:11"] })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("no longer accessible");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("leaves the draft available when a record the turn never saw becomes unreadable", async () => {
    vi.mocked(sourceRefsAccessible).mockImplementation(async (refs) => !refs.some((ref) => ref.ref === "expense:12"));
    const outcome = await executeTool(
      context({ getTurnSourceRefs: () => [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
      ] }),
      "propose_expense_draft",
      JSON.stringify(draft)
    );
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledWith(expect.objectContaining({
      sourceRefs: [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
      ],
    }));
  });

  it("fails closed when a supporting record becomes unreadable", async () => {
    vi.mocked(sourceRefsAccessible).mockImplementation(async (refs) => !refs.some((ref) => ref.ref === "expense:11"));
    const outcome = await executeTool(
      context({ getTurnSourceRefs: () => [
        { ref: "group:7", groupId: 7 },
        { ref: "expense:11", groupId: 7 },
      ] }),
      "propose_expense_draft",
      JSON.stringify(draft)
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("no longer accessible");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });
});

describe("search honesty", () => {
  function expenseRows(from: number, to: number) {
    const rows: Record<string, unknown>[] = [];
    for (let id = from; id >= to; id--) {
      rows.push({
        id,
        group_id: 7,
        group_name: "Eaters",
        title: `Expense ${id}`,
        amount_cents: 1000 + id,
        currency: "USD",
        converted_cents: 1000 + id,
        date: "2026-12-04",
        payer_id: 1,
        payer_name: "Mia",
        split_method: "equal",
        notes: "",
      });
    }
    return rows;
  }

  function installExpensePages(pages: Record<string, unknown>[][]) {
    let index = 0;
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) {
        return Promise.resolve(pages[index++] ?? []);
      }
      return Promise.resolve([]);
    });
  }

  it("pages a single kind with no overlap and reports exhaustive only on the last page", async () => {
    installExpensePages([expenseRows(25, 15), expenseRows(15, 5), expenseRows(5, 1)]);
    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", limit: 10, after: cursor }));
      expect(outcome.ok).toBe(true);
      const result = outcome.result as { results: { ref: string }[]; after: string | null; exhaustive: boolean; hasMore: boolean };
      const ids = result.results.map((row) => Number(row.ref.split(":")[1]));
      seen.push(...ids);
      pages++;
      if (!result.hasMore) {
        expect(result.exhaustive).toBe(true);
        expect(result.after).toBeNull();
        break;
      }
      expect(result.exhaustive).toBe(false);
      expect(result.after).toEqual(expect.any(String));
      cursor = result.after ?? undefined;
    }
    expect(pages).toBe(3);
    expect(seen).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index));
    expect(new Set(seen).size).toBe(25);
    const keysetStatement = (mocks.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(keysetStatement).toContain("e.expense_date <");
  });

  it("pages kind=all the same way", async () => {
    installExpensePages([expenseRows(25, 15), expenseRows(15, 5), expenseRows(5, 1)]);
    const seen: number[] = [];
    let cursor: string | undefined;
    for (;;) {
      const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "all", limit: 10, after: cursor }));
      const result = outcome.result as { results: { ref: string }[]; after: string | null; exhaustive: boolean; hasMore: boolean };
      seen.push(...result.results.map((row) => Number(row.ref.split(":")[1])));
      if (!result.hasMore) {
        expect(result.exhaustive).toBe(true);
        break;
      }
      cursor = result.after ?? undefined;
    }
    expect(seen).toEqual(Array.from({ length: 25 }, (_, index) => 25 - index));
  });

  it("rejects a continuation used with different filters", async () => {
    installExpensePages([expenseRows(25, 15)]);
    const first = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "dinner", limit: 10 }));
    const after = (first.result as { after: string }).after;
    const second = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "pizza", limit: 10, after }));
    expect(second.ok).toBe(false);
    expect(second.error).toContain("does not match these filters");
  });
});

describe("summarize_records", () => {
  function summaryRow(id: number) {
    return {
      id, title: `Orbit ${id}`, date: "2026-12-01", amount_cents: 128,
      currency: "USD", group_id: 23, group_name: "Orbit",
    };
  }

  function summaryResult(byCurrency: { currency: string; count: number; total_cents: number }[], rows: Record<string, unknown>[]) {
    return [{
      match_count: byCurrency.reduce((sum, entry) => sum + entry.count, 0),
      by_currency: byCurrency,
      all_refs: rows,
    }];
  }

  it("returns 70.40 for 55 USD expenses on a call and again on a follow-up", async () => {
    const rows = Array.from({ length: 55 }, (_, index) => summaryRow(index + 1));
    for (let run = 0; run < 2; run++) {
      mocks.sql.mockResolvedValueOnce(summaryResult([{ currency: "USD", count: 55, total_cents: 7040 }], rows));
      const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
        query: "orbit", kind: "expense", measure: "total_spend",
      }));
      expect(outcome.ok).toBe(true);
      const result = outcome.result as {
        measure: string;
        matchCount: number;
        exhaustive: boolean;
        byCurrency: { currency: string; count: number; total: string; totalCents: number }[];
        sample: { ref: string }[];
      };
      expect(result).toMatchObject({
        measure: "total_spend",
        matchCount: 55,
        exhaustive: true,
        byCurrency: [{ currency: "USD", count: 55, total: "$70.40", totalCents: 7040 }],
      });
      expect(result.sample).toHaveLength(20);
      expect(outcome.refs).toHaveLength(56);
      expect(outcome.refs).toContainEqual(expect.objectContaining({ ref: "group:23", label: "Orbit" }));
      const aggregates = (outcome.subjects ?? []).filter((subject) => subject.kind === "aggregate");
      const whole = aggregates.find((subject) => subject.kind === "aggregate" && subject.group === null);
      const orbit = aggregates.find((subject) => subject.kind === "aggregate" && subject.group?.id === 23);
      expect(whole).toMatchObject({ kind: "aggregate", measure: "total_spend", currency: "USD", amountCents: 7040, count: 55 });
      expect(orbit).toMatchObject({ kind: "aggregate", measure: "total_spend", currency: "USD", amountCents: 7040, count: 55 });
    }
  });













  it("returns two currency rows and never a converted grand total", async () => {
    mocks.sql.mockResolvedValueOnce(summaryResult([
      { currency: "CAD", count: 2, total_cents: 2250 },
      { currency: "USD", count: 3, total_cents: 6000 },
    ], [summaryRow(1), summaryRow(2)]));
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "total_spend",
    }));
    const result = outcome.result as Record<string, unknown> & { byCurrency: { currency: string; total: string }[] };
    expect(result.byCurrency).toEqual([
      { currency: "CAD", count: 2, total: "CA$22.50", totalCents: 2250 },
      { currency: "USD", count: 3, total: "$60.00", totalCents: 6000 },
    ]);
    expect(result).not.toHaveProperty("grandTotal");
    expect(result).not.toHaveProperty("total");
  });

  it("discloses the Orbit group so its marker never reaches the stored body", async () => {
    const rows = Array.from({ length: 55 }, (_, index) => summaryRow(index + 1));
    mocks.sql.mockResolvedValueOnce(summaryResult([{ currency: "USD", count: 55, total_cents: 7040 }], rows));
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      query: "orbit", kind: "all", measure: "total_spend",
    }));
    const returned = new Map(outcome.refs.map((ref) => [ref.ref, ref]));
    const rendered = renderAnswerMarkers(
      "They're all in the Orbit group [[group:23]], not Eaters.",
      returned,
      new Set(["group:23"])
    );
    expect(rendered.body).toBe("They're all in the Orbit group, not Eaters.");
    expect(rendered.links).toContainEqual(expect.objectContaining({ kind: "group", recordId: 23, label: "Orbit" }));
  });

  it("echoes the measure and returns different totals for your share and total spend", async () => {
    mocks.sql.mockResolvedValueOnce(summaryResult([{ currency: "USD", count: 1, total_cents: 2000 }], [summaryRow(1)]));
    const share = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "your_share",
    }));
    mocks.sql.mockResolvedValueOnce(summaryResult([{ currency: "USD", count: 1, total_cents: 5000 }], [summaryRow(1)]));
    const spend = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "total_spend",
    }));
    expect((share.result as { measure: string; byCurrency: { total: string }[] }).measure).toBe("your_share");
    expect((spend.result as { measure: string; byCurrency: { total: string }[] }).measure).toBe("total_spend");
    expect((share.result as { byCurrency: { total: string }[] }).byCurrency[0].total).toBe("$20.00");
    expect((spend.result as { byCurrency: { total: string }[] }).byCurrency[0].total).toBe("$50.00");
  });

  it("carries both the matched count and the count with a caller share for your_share", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      ...summaryRow(index + 1),
      has_share: index < 3,
    }));
    mocks.sql.mockResolvedValueOnce([{
      match_count: 5,
      by_currency: [{ currency: "USD", count: 5, total_cents: 5000, share_count: 3 }],
      all_refs: rows,
    }]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "your_share",
    }));
    const aggregate = (outcome.subjects ?? []).find((subject) => subject.kind === "aggregate" && subject.group === null);
    expect(aggregate).toMatchObject({ kind: "aggregate", measure: "your_share", count: 3, amountCents: 5000, currency: "USD" });
  });

  it("excludes rows in a group the caller left and returns count zero with no invented total", async () => {
    mocks.sql.mockResolvedValueOnce(summaryResult([], []));
    const outcome = await executeTool(context({ viewerId: 99 }), "summarize_records", JSON.stringify({
      kind: "expense", measure: "total_spend",
    }));
    const result = outcome.result as { matchCount: number; byCurrency: unknown[] };
    expect(result.matchCount).toBe(0);
    expect(result.byCurrency).toEqual([]);
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("EXISTS (SELECT 1 FROM group_members me WHERE me.group_id = e.group_id AND me.user_id =");
    expect(mocks.sql.mock.calls[0].slice(1)).toContain(99);
  });
});

describe("what_if", () => {
  it("returns hypothetical before and after obligations without writing", async () => {
    mocks.sql.mockResolvedValue([
      { id: 7, name: "Eaters", currency: "USD", user_id: 1, display_name: "Mia", net_cents: -3834 },
      { id: 7, name: "Eaters", currency: "USD", user_id: 2, display_name: "Ben", net_cents: 3834 },
    ]);
    const outcome = await executeTool(context(), "what_if", JSON.stringify({
      payments: [{ fromUserId: 1, toUserId: 2, amountCents: 2000 }],
    }));
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { before: { direction: string; amountCents: number }[]; after: { direction: string; amountCents: number }[]; hypothetical: boolean };
    expect(result.hypothetical).toBe(true);
    expect(result.before).toEqual([expect.objectContaining({ direction: "you_owe", amountCents: 3834 })]);
    expect(result.after).toEqual([expect.objectContaining({ direction: "you_owe", amountCents: 1834 })]);
    const statements = mocks.sql.mock.calls.map((call) => (call[0] as TemplateStringsArray).join("?"));
    expect(statements.every((statement) => !/INSERT|UPDATE|DELETE/i.test(statement))).toBe(true);
  });
});

describe("what_if Ridge transfers and exclusions", () => {
  const ridgeRows = [
    { id: 7, name: "Ridge", currency: "USD", user_id: 1, display_name: "Iva", net_cents: 8533 },
    { id: 7, name: "Ridge", currency: "USD", user_id: 2, display_name: "Jon", net_cents: -2757 },
    { id: 7, name: "Ridge", currency: "USD", user_id: 3, display_name: "Kai", net_cents: -5776 },
  ];

  function installRidge(exclusion: Record<string, unknown>[] | null) {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const statement = strings.join("?");
      if (statement.includes("FROM settlements s")) return Promise.resolve(exclusion ?? []);
      if (statement.includes("group_balance_rows")) return Promise.resolve(ridgeRows);
      return Promise.resolve([]);
    });
  }

  it("returns every viewer transfer and leaves out an existing payment", async () => {
    installRidge([{
      id: 12, group_id: 7, payer_id: 2, recipient_id: 1, cents: 1000,
      amount_cents: 1000, currency: "USD", date: "2026-11-25", payer_name: "Jon", recipient_name: "Iva",
    }]);
    const outcome = await executeTool(context({ viewerId: 1 }), "what_if", JSON.stringify({
      exclude: ["payment:12"],
    }));
    expect(outcome.ok).toBe(true);
    const result = outcome.result as {
      before: { personName: string; direction: string; amountCents: number; groupName: string; currency: string }[];
      after: { personName: string; direction: string; amountCents: number }[];
      groups: { before: unknown[]; after: unknown[] }[];
    };
    expect(result.before).toEqual(expect.arrayContaining([
      expect.objectContaining({ personName: "Jon", direction: "owes_you", amountCents: 2757, groupName: "Ridge", currency: "USD" }),
      expect.objectContaining({ personName: "Kai", direction: "owes_you", amountCents: 5776 }),
    ]));
    expect(result.before).toHaveLength(2);
    expect(result.after).toEqual(expect.arrayContaining([
      expect.objectContaining({ personName: "Jon", direction: "owes_you", amountCents: 3757 }),
      expect.objectContaining({ personName: "Kai", direction: "owes_you", amountCents: 5776 }),
    ]));
    expect(result.after).toHaveLength(2);
    expect(result.groups[0].before).toHaveLength(2);
    const statements = mocks.sql.mock.calls.map((call) => (call[0] as TemplateStringsArray).join("?"));
    expect(statements.every((statement) => !/INSERT|UPDATE|DELETE/i.test(statement))).toBe(true);
  });



  it("refuses to exclude a record the viewer cannot read", async () => {
    installRidge([]);
    const outcome = await executeTool(context({ viewerId: 1 }), "what_if", JSON.stringify({
      exclude: ["payment:12"],
    }));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("only exclude records you can read");
  });
});

describe("draft duplicate guard and abort", () => {
  const draft = {
    title: "Dinner",
    amountCents: 2000,
    currency: "USD",
    date: "2026-12-04",
    payerId: 1,
    categoryId: null,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }],
  };

  it("refuses a draft matching an expense already confirmed from this chat and names it", async () => {
    mocks.sql.mockResolvedValueOnce([{
      expense_id: 55, title: "Dinner", amount_cents: 2000, currency: "USD", date: "2026-12-04", payer_id: 1,
    }]);
    const outcome = await executeTool(context(), "propose_expense_draft", JSON.stringify(draft));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("expense:55");
    expect(outcome.error).toContain("separateFrom: 55");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("allows the same expense when the user says it is separate", async () => {
    mocks.sql.mockResolvedValueOnce([{
      expense_id: 55, title: "Dinner", amount_cents: 2000, currency: "USD", date: "2026-12-04", payer_id: 1,
    }]);
    const outcome = await executeTool(context(), "propose_expense_draft", JSON.stringify({ ...draft, separateFrom: 55 }));
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalled();
  });

  it("does not save a draft after the turn signal aborts", async () => {
    const controller = new AbortController();
    mocks.loadActiveDraft.mockImplementationOnce(async () => {
      controller.abort();
      return null;
    });
    const outcome = await executeTool(
      context({ signal: controller.signal }),
      "propose_expense_draft",
      JSON.stringify(draft)
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("nothing was recorded");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("cancels a draft that the database finished saving after the deadline fired", async () => {
    const controller = new AbortController();
    mocks.loadActiveDraft.mockResolvedValueOnce({ id: 8 });
    mocks.saveActiveDraft.mockImplementationOnce(async () => {
      controller.abort();
      return 9;
    });
    const outcome = await executeTool(
      context({ signal: controller.signal }),
      "propose_expense_draft",
      JSON.stringify(draft)
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("nothing was recorded");
    expect(mocks.cancelDraftById).toHaveBeenCalledWith(9, 4, 1);
    expect(mocks.cancelDraftById).not.toHaveBeenCalledWith(8, 4, 1);
  });
});

describe("outside-group balances", () => {
  it("labels direct friend obligations as Outside groups in the tool result and facts", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [{ groupId: null, groupName: null, currency: "USD", netCents: 500 }]],
    ]));
    mocks.sql.mockResolvedValueOnce([{ id: 2, display_name: "Ben" }]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_balances", "{}");
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { groupObligations: Record<string, unknown>[] };
    expect(result.groupObligations).toEqual([
      expect.objectContaining({ personId: 2, groupId: null, groupName: "Outside groups", direction: "owes_you", amountCents: 500 }),
    ]);
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "balance", scope: "outside_groups", direction: "owes_you", amountCents: 500 }),
    ]));
  });
});

describe("ledger list coverage", () => {
  it("returns how many entries were shown out of how many for each capped list", async () => {
    const expenses = Array.from({ length: 60 }, (_, index) => ({
      id: index + 1,
      title: `Expense ${index + 1}`,
      date: "2026-12-01",
      payerId: 1,
      convertedCents: 100,
      currency: "USD",
    }));
    const repayments = Array.from({ length: 55 }, (_, index) => ({
      id: index + 1,
      payerId: 1,
      convertedCents: 100,
      date: "2026-12-01",
      currency: "USD",
    }));
    const group = {
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      direction: "viewer_owes_counterparty",
      canonicalTransferCents: 0,
      canonicalSignedCents: 0,
      viewerGroupNetCents: 0,
      counterpartyGroupNetCents: 0,
      directBilateralNetCents: 0,
      nettingDeltaCents: 0,
      driftCents: 0,
      incompleteAttribution: false,
      attributionDisclosures: [],
      roundingNote: null,
      expenses,
      repayments,
      adjustments: [],
      links: [],
      viewerLedger: {
        paidCents: 0,
        shareCents: 0,
        paymentNetCents: 0,
        adjustmentNetCents: 0,
        explainedNetCents: 0,
        expenses,
        payments: repayments,
        adjustments: [],
      },
    };
    mocks.computeCanonicalDebtTrace.mockResolvedValue({
      viewerId: 1,
      counterpartyId: 2,
      counterpartyName: "Ben",
      groups: [group],
      directPayments: [],
    });
    const outcome = await executeTool(context(), "explain_ledger", JSON.stringify({ personId: 2 }));
    const result = outcome.result as { groups: Record<string, unknown>[] };
    expect(result.groups[0]).toMatchObject({
      expensesShown: 50,
      expenseCount: 60,
      repaymentsShown: 50,
      repaymentCount: 55,
      adjustmentsShown: 0,
      adjustmentCount: 0,
      partial: true,
      viewerLedger: {
        expensesShown: 50,
        expenseCount: 60,
        paymentsShown: 50,
        paymentCount: 55,
        adjustmentsShown: 0,
        adjustmentCount: 0,
        partial: true,
      },
    });
  });

  it("carries group and trace coverage, partial flags and disclosures into the result", async () => {
    const group = {
      groupId: 7,
      groupName: "Eaters",
      currency: "USD",
      direction: "viewer_owes_counterparty",
      canonicalTransferCents: 0,
      canonicalSignedCents: 0,
      viewerGroupNetCents: 0,
      counterpartyGroupNetCents: 0,
      directBilateralNetCents: 0,
      nettingDeltaCents: 0,
      driftCents: 0,
      incompleteAttribution: true,
      partialCoverage: true,
      coverage: { expensesListed: 2, expensesTotal: 5 },
      attributionDisclosures: [],
      roundingNote: null,
      expenses: [],
      repayments: [],
      adjustments: [],
      links: [],
      viewerLedger: {
        paidCents: 0,
        shareCents: 0,
        paymentNetCents: 0,
        adjustmentNetCents: 0,
        explainedNetCents: 0,
        expenses: [],
        payments: [],
        adjustments: [],
      },
    };
    const disclosure = "Only 1 of 3 shared groups are included; 2 groups are left out.";
    mocks.computeCanonicalDebtTrace.mockResolvedValue({
      viewerId: 1,
      counterpartyId: 2,
      counterpartyName: "Ben",
      groups: [group],
      directPayments: [],
      partialCoverage: true,
      coverage: { groupsListed: 1, groupsTotal: 3, directPaymentsListed: 0, directPaymentsTotal: 0 },
      disclosures: [disclosure],
    });
    const outcome = await executeTool(context(), "explain_ledger", JSON.stringify({ personId: 2 }));
    const result = outcome.result as {
      groups: Record<string, unknown>[];
      partialCoverage: boolean;
      coverage: unknown;
      disclosures: string[];
    };
    expect(result.groups[0]).toMatchObject({
      partialCoverage: true,
      coverage: { expensesListed: 2, expensesTotal: 5 },
      partial: true,
      viewerLedger: { partial: true },
    });
    expect(result.groups[0]).not.toHaveProperty("expenseShown");
    expect(result.groups[0]).not.toHaveProperty("repaymentShown");
    expect(result.groups[0]).not.toHaveProperty("adjustmentShown");
    expect((result.groups[0].viewerLedger as Record<string, unknown>)).not.toHaveProperty("paymentShown");
    expect(result.partialCoverage).toBe(true);
    expect(result.coverage).toEqual({
      groupsListed: 1, groupsTotal: 3, directPaymentsListed: 0, directPaymentsTotal: 0,
    });
    expect(result.disclosures).toEqual([disclosure]);
  });
});

describe("payment record facts", () => {
  it("names the counterparty and marks a payment outside groups", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 8, group_id: null, group_name: null, payer_id: 1, payer_name: "Mia",
      recipient_id: 2, recipient_name: "Ben", amount_cents: 500, currency: "USD",
      converted_cents: 500, unit_id: null, unit_name: null, date: "2026-11-26", note: "",
    }]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "payment:8" }));
    expect(outcome.ok).toBe(true);
    expect(outcome.subjects?.[0]).toMatchObject({
      kind: "record", recordKind: "payment", recordId: 8, amountCents: 500, currency: "USD",
      payer: expect.objectContaining({ id: 1, name: "Mia" }),
      shares: [expect.objectContaining({ cents: 500, person: expect.objectContaining({ id: 2, name: "Ben" }) })],
      group: null,
    });
  });

  it("names the counterparty and group for a payment inside a group", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 9, group_id: 7, group_name: "Home", payer_id: 2, payer_name: "Ben",
      recipient_id: 1, recipient_name: "Mia", amount_cents: 2000, currency: "USD",
      converted_cents: 2000, unit_id: null, unit_name: null, date: "2026-11-25", note: "",
    }]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "payment:9" }));
    expect(outcome.ok).toBe(true);
    expect(outcome.subjects?.[0]).toMatchObject({
      kind: "record", recordKind: "payment", recordId: 9, amountCents: 2000, currency: "USD",
      payer: expect.objectContaining({ id: 2, name: "Ben" }), group: expect.objectContaining({ id: 7, name: "Home" }),
    });
  });
});

describe("search result shape and cap", () => {
  function coffeeRows(count: number, titleLength = 9) {
    const rows: Record<string, unknown>[] = [];
    for (let id = count; id >= 1; id--) {
      rows.push({
        id,
        group_id: 7,
        group_name: "Eaters",
        title: `Coffee ${"x".repeat(Math.max(0, titleLength - 9))}`,
        amount_cents: 1850,
        currency: "USD",
        converted_cents: 1850,
        date: "2026-12-05",
        payer_id: 1,
        payer_name: "Mia",
        split_method: "equal",
        notes: "a long note that should not be sent to the model for list results ".repeat(8),
      });
    }
    return rows;
  }

  it("fits 25 coffee-run rows in one untruncated page with list-only fields", async () => {
    mocks.sql.mockResolvedValueOnce(coffeeRows(25));
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "coffee" }));
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { results: Record<string, unknown>[]; exhaustive: boolean; hasMore: boolean };
    expect(result.results).toHaveLength(25);
    expect(result.exhaustive).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(8_000);
    expect(Object.keys(result.results[0]).sort()).toEqual([
      "amountCents", "currency", "date", "groupId", "groupName", "payerName", "ref", "title",
    ].sort());
    expect(result.results[0]).not.toHaveProperty("notes");
    expect(result.results[0]).not.toHaveProperty("splitMethod");
    expect(result.results[0]).not.toHaveProperty("convertedCents");
  });

  it("fits the default 50-row page within the tool-result cap", async () => {
    mocks.sql.mockResolvedValueOnce(coffeeRows(50));
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "coffee" }));
    const result = outcome.result as { results: unknown[]; exhaustive: boolean; hasMore: boolean };
    expect(result.results).toHaveLength(50);
    expect(result.exhaustive).toBe(true);
    expect(result.hasMore).toBe(false);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(8_000);
  });

  it("returns fewer rows with a continuation instead of emitting JSON over the cap", async () => {
    mocks.sql.mockResolvedValueOnce(coffeeRows(60, 400));
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "coffee" }));
    expect(outcome.ok).toBe(true);
    const result = outcome.result as { results: unknown[]; exhaustive: boolean; hasMore: boolean; after: string | null };
    expect(result.results.length).toBeGreaterThan(0);
    expect(result.results.length).toBeLessThan(50);
    expect(result.hasMore).toBe(true);
    expect(result.exhaustive).toBe(false);
    expect(result.after).toEqual(expect.any(String));
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(8_000);
    expect(() => JSON.parse(JSON.stringify(result))).not.toThrow();
  });

  it("keeps a numeric groupId and groupName on every source ref for kind expense and kind all", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      if (strings.join("?").includes("FROM expenses e")) return Promise.resolve(coffeeRows(25));
      return Promise.resolve([]);
    });
    for (const kind of ["expense", "all"]) {
      const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind, query: "coffee" }));
      const refs = collectOutcomeSourceRefs(outcome);
      expect(refs.filter((ref) => ref.ref.startsWith("expense:"))).toHaveLength(25);
      for (const ref of refs) {
        expect(typeof ref.groupId).toBe("number");
        expect(ref.groupId).toBe(7);
        if (ref.ref.startsWith("expense:")) expect(ref.groupName).toBe("Eaters");
      }
    }
  });
});

describe("search refs support answer-named links", () => {
  it("carries a message body and its direct-chat href", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 94, channel: "dm", group_id: null, group_name: null, sender_id: 2, sender_name: "Ben",
      body: "i still have your marmalade jar", date: "2026-12-06", friend_id: 27, friend_name: "Ben",
    }]);
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "message", query: "marmalade", personId: 27 }));
    expect(outcome.ok).toBe(true);
    const refs = collectOutcomeRefs(outcome);
    expect(refs[0]).toMatchObject({
      ref: "message:94",
      href: "/chat/27?message=94",
      body: "i still have your marmalade jar",
    });
    const accessible = new Set(refs.map((ref) => ref.ref));
    const links = mergeMessageLinks([], [], accessible, 12, namedRecordLinks(
      "Ben sent you a direct message about it on 2026-12-06: \"i still have your marmalade jar\"",
      refs,
      accessible
    ));
    expect(links.map((link) => link.href)).toEqual(["/chat/27?message=94"]);
  });

  it("carries a unit name and a recurring fact with its amount", async () => {
    mocks.sql.mockResolvedValueOnce([{ id: 5, group_id: 19, group_name: "Home", name: "Apartment 4B", date: "2026-12-01" }]);
    const unit = await executeTool(context(), "search_records", JSON.stringify({ query: "apartment 4b", kind: "unit" }));
    const unitRefs = collectOutcomeRefs(unit);
    expect(unitRefs[0]).toMatchObject({
      ref: "unit:5", href: "/groups/19?tab=balances&unit=5", name: "Apartment 4B",
    });
    const unitAccessible = new Set(unitRefs.map((ref) => ref.ref));
    const unitLinks = mergeMessageLinks([], [], unitAccessible, 12, namedRecordLinks(
      "Yes. The Home group has a unit called Apartment 4B.",
      unitRefs,
      unitAccessible
    ));
    expect(unitLinks.map((link) => link.href)).toEqual(["/groups/19?tab=balances&unit=5"]);

    mocks.sql.mockResolvedValueOnce([{
      id: 5, group_id: 17, group_name: "Eaters", title: "Weekly kombucha", amount_cents: 1200,
      currency: "USD", payer_id: 3, payer_name: "Mia", cadence: "weekly", active: true,
      unit_id: null, unit_name: null, category_id: null, category_name: null, notes: "",
      participant_ids: [3, 2], date: "2027-03-01",
    }]);
    const recurring = await executeTool(context(), "search_records", JSON.stringify({ kind: "recurring", groupId: 17 }));
    expect(recurring.subjects?.[0]).toMatchObject({
      kind: "record", recordKind: "recurring", recordId: 5, title: "Weekly kombucha", amountCents: 1200, currency: "USD",
      href: "/groups/17?recurring=5",
    });
  });
});

describe("friend request reads", () => {
  it("returns only the caller's own pending request with a record href and no invite code", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 31, from_id: 2, to_id: 1, other_id: 2, display_name: "Ben", username: "ben",
      direction: "incoming", date: "2026-12-01", total_count: 1,
    }]);
    const outcome = await executeTool(context({ viewerId: 1 }), "search_records", JSON.stringify({ kind: "friend_request" }));
    expect(outcome.ok).toBe(true);
    const results = (outcome.result as { results: Record<string, unknown>[] }).results;
    expect(results[0]).toMatchObject({
      ref: "friend_request:31",
      href: "/balances?friendRequest=31",
      direction: "incoming",
      displayName: "Ben",
      username: "ben",
      groupId: null,
    });
    expect(JSON.stringify(outcome.result)).not.toMatch(/invite/i);
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("fr.from_id = ");
    expect(statement).toContain("fr.to_id = ");
  });

  it("reads one friend request by ref only for a party to it", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 31, from_id: 2, to_id: 1, other_id: 2, display_name: "Ben", username: "ben",
      direction: "incoming", created_at: "2026-12-01T00:00:00Z",
    }]);
    const outcome = await executeTool(context({ viewerId: 1 }), "get_record", JSON.stringify({ ref: "friend_request:31" }));
    expect(outcome.ok).toBe(true);
    expect(outcome.result).toMatchObject({
      record: {
        kind: "friend_request", id: 31, direction: "incoming",
        otherId: 2, displayName: "Ben", username: "ben",
      },
    });
    mocks.sql.mockResolvedValueOnce([]);
    const denied = await executeTool(context({ viewerId: 9 }), "get_record", JSON.stringify({ ref: "friend_request:31" }));
    expect(denied.ok).toBe(false);
  });
});

describe("summarize_records paid_by", () => {
  function payerRow(
    payerId: number,
    payerName: string,
    currency: string,
    entries: { id: number; title: string; date: string; amountCents: number; groupId?: number; groupName?: string }[]
  ) {
    return {
      currency,
      payer_id: payerId,
      payer_name: payerName,
      count: entries.length,
      total_cents: entries.reduce((sum, entry) => sum + entry.amountCents, 0),
      refs: entries.map((entry) => ({
        id: entry.id,
        title: entry.title,
        date: entry.date,
        amount_cents: entry.amountCents,
        group_id: entry.groupId ?? 7,
        group_name: entry.groupName ?? "Eaters",
      })),
    };
  }

  function fixtureOne() {
    return [
      payerRow(1, "Mia", "USD", [
        { id: 101, title: "Harbor Lights Diner", date: "2026-12-04", amountCents: 4637 },
        { id: 102, title: "Thai place", date: "2026-11-20", amountCents: 3001 },
        { id: 103, title: "Coffee run", date: "2026-11-02", amountCents: 2000 },
      ]),
      payerRow(2, "Ben", "USD", [
        { id: 104, title: "Groceries", date: "2026-11-28", amountCents: 7500 },
      ]),
      payerRow(3, "Cat", "USD", [
        { id: 105, title: "Pizza", date: "2026-11-18", amountCents: 5200 },
      ]),
      payerRow(4, "Lia", "USD", [
        { id: 106, title: "Museum", date: "2026-11-11", amountCents: 4637 },
      ]),
    ];
  }

  it("returns the first payer fixture with integer totals, counts, refs and ranks", async () => {
    mocks.sql.mockResolvedValueOnce(fixtureOne());
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", groupId: 7, measure: "paid_by",
    }));
    expect(outcome.ok).toBe(true);
    const result = outcome.result as {
      matchCount: number;
      payers: { personName: string; totalCents: number; count: number; rank: number; tied: boolean; refs: string[] }[];
    };
    expect(result.matchCount).toBe(6);
    expect(result.payers.map((payer) => [payer.personName, payer.totalCents, payer.count, payer.rank])).toEqual([
      ["you", 9638, 3, 1],
      ["Ben", 7500, 1, 2],
      ["Cat", 5200, 1, 3],
      ["Lia", 4637, 1, 4],
    ]);
    expect(result.payers[0].refs).toEqual(["expense:101", "expense:102", "expense:103"]);
    expect(result.payers.every((payer) => payer.tied === false)).toBe(true);
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "paid_by", payer: expect.objectContaining({ id: 1 }), amountCents: 9638, count: 3 }),
    ]));
  });





  it("emits no person ref for the viewer and only group-accessible refs when the viewer is the top payer", async () => {
    mocks.sql.mockResolvedValueOnce(fixtureOne());
    const outcome = await executeTool(
      context({
        memberIds: new Set([1, 2, 3, 4]),
        memberNames: new Map([[1, "Mia"], [2, "Ben"], [3, "Cat"], [4, "Lia"]]),
      }),
      "summarize_records",
      JSON.stringify({ kind: "expense", groupId: 7, measure: "paid_by" })
    );
    expect(outcome.ok).toBe(true);
    const refs = outcome.refs;
    expect(refs.some((ref) => ref.kind === "person" && ref.recordId === 1)).toBe(false);
    expect(refs.map((ref) => ref.ref)).not.toContain("person:1");
    expect(refs).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: "expense:101", kind: "expense", groupId: 7 }),
      expect.objectContaining({ ref: "expense:103", kind: "expense", groupId: 7 }),
      expect.objectContaining({ ref: "group:7", kind: "group", recordId: 7 }),
    ]));
    for (const ref of refs) {
      expect(["expense", "group", "person"]).toContain(ref.kind);
      if (ref.kind === "expense") {
        expect(ref.groupId).toBe(7);
        expect([101, 102, 103, 104, 105, 106]).toContain(ref.recordId);
      } else if (ref.kind === "group") {
        expect(ref.recordId).toBe(7);
      } else {
        expect([2, 3, 4]).toContain(ref.recordId);
      }
    }
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "paid_by", payer: expect.objectContaining({ id: 1 }), amountCents: 9638 }),
    ]));
  });

  it("returns the replay payer fixture including Eve's zero", async () => {
    mocks.sql.mockResolvedValueOnce([
      payerRow(1, "Mia", "USD", [
        { id: 201, title: "Sushi night", date: "2026-12-01", amountCents: 10000 },
        { id: 202, title: "Brunch", date: "2026-11-22", amountCents: 6200 },
        { id: 203, title: "Harbor Lights Diner", date: "2026-11-10", amountCents: 4637 },
      ]),
      payerRow(2, "Ben", "USD", [{ id: 204, title: "Tacos", date: "2026-11-19", amountCents: 4710 }]),
      payerRow(3, "Cat", "USD", [{ id: 205, title: "Bagels", date: "2026-11-15", amountCents: 3500 }]),
      payerRow(4, "Lia", "USD", [{ id: 206, title: "Ferry", date: "2026-11-08", amountCents: 4637 }]),
    ]);
    const outcome = await executeTool(
      context({
        memberIds: new Set([1, 2, 3, 4, 5]),
        memberNames: new Map([[1, "Mia"], [2, "Ben"], [3, "Cat"], [4, "Lia"], [5, "Eve"]]),
      }),
      "summarize_records",
      JSON.stringify({ kind: "expense", groupId: 7, measure: "paid_by" })
    );
    const result = outcome.result as {
      payers: { personName: string; totalCents: number; count: number; rank: number }[];
    };
    expect(result.payers.map((payer) => [payer.personName, payer.totalCents, payer.count])).toEqual([
      ["you", 20837, 3],
      ["Ben", 4710, 1],
      ["Lia", 4637, 1],
      ["Cat", 3500, 1],
      ["Eve", 0, 0],
    ]);
    expect(result.payers.find((payer) => payer.personName === "Eve")?.rank).toBe(5);
  });

  it("filters paid_by to payer rows only, never a share row", async () => {
    const rows = [
      payerRow(1, "Mia", "USD", [{ id: 301, title: "Dinner Mia paid", date: "2026-12-02", amountCents: 6000 }]),
      payerRow(2, "Ben", "USD", [{ id: 302, title: "Dinner Ben paid", date: "2026-12-01", amountCents: 4000 }]),
    ];
    mocks.sql.mockImplementation((_strings: TemplateStringsArray, ...values: unknown[]) => {
      const payerId = values[2];
      return Promise.resolve(rows.filter((entry) => payerId === null || entry.payer_id === payerId));
    });
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "paid_by", personId: 1,
    }));
    const result = outcome.result as { payers: { personName: string; totalCents: number }[] };
    expect(result.payers).toEqual([expect.objectContaining({ personName: "you", totalCents: 6000 })]);
    const statement = (mocks.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("e.payer_id =");
    expect(statement).not.toContain("expense_shares");
  });

  it("ranks ties explicitly and never combines currencies", async () => {
    mocks.sql.mockResolvedValueOnce([
      payerRow(1, "Mia", "USD", [{ id: 401, title: "Dinner", date: "2026-12-01", amountCents: 7500 }]),
      payerRow(2, "Ben", "USD", [{ id: 402, title: "Lunch", date: "2026-12-01", amountCents: 7500 }]),
      payerRow(3, "Cat", "USD", [{ id: 403, title: "Coffee", date: "2026-12-01", amountCents: 3500 }]),
      payerRow(1, "Mia", "CAD", [{ id: 404, title: "Montreal", date: "2026-11-25", amountCents: 5000 }]),
    ]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "paid_by",
    }));
    const result = outcome.result as {
      byCurrency: { currency: string; totalCents: number; payers: { personName: string; totalCents: number; rank: number; tied: boolean }[] }[];
    };
    expect(result.byCurrency).toHaveLength(2);
    const usd = result.byCurrency.find((entry) => entry.currency === "USD")!;
    const cad = result.byCurrency.find((entry) => entry.currency === "CAD")!;
    expect(usd).toMatchObject({ totalCents: 18500 });
    expect(usd.payers.slice(0, 2)).toEqual([
      expect.objectContaining({ personName: "you", totalCents: 7500, rank: 1, tied: true }),
      expect.objectContaining({ personName: "Ben", totalCents: 7500, rank: 1, tied: true }),
    ]);
    expect(cad).toMatchObject({ totalCents: 5000 });
    expect(cad.payers[0]).toMatchObject({ personName: "you", rank: 1, tied: false });
  });

  it("keeps a former payer's name and records but emits no accessible profile ref", async () => {
    mocks.sql.mockResolvedValueOnce([
      payerRow(9, "Former", "USD", [{ id: 301, title: "Old dinner", date: "2026-10-01", amountCents: 5000 }]),
    ]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", groupId: 7, measure: "paid_by",
    }));
    expect(outcome.ok).toBe(true);
    const payers = (outcome.result as { payers: { personId: number; personName: string; totalCents: number }[] }).payers;
    expect(payers).toEqual(expect.arrayContaining([expect.objectContaining({ personId: 9, personName: "Former", totalCents: 5000 })]));
    expect(outcome.refs.some((ref) => ref.kind === "person" && ref.recordId === 9)).toBe(false);
    expect(outcome.refs).toContainEqual(expect.objectContaining({ ref: "expense:301", kind: "expense", groupId: 7 }));
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "paid_by", amountCents: 5000 }),
      expect.objectContaining({ kind: "record", recordKind: "expense", amountCents: 5000 }),
    ]));
  });

  it("links a payer the viewer can still reach through a friendship", async () => {
    mocks.sql.mockResolvedValueOnce([
      payerRow(9, "Friend", "USD", [{ id: 302, title: "Trip", date: "2026-10-02", amountCents: 2500 }]),
    ]);
    mocks.sql.mockResolvedValueOnce([{ id: 9 }]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "paid_by",
    }));
    expect(outcome.ok).toBe(true);
    expect(outcome.refs).toContainEqual(expect.objectContaining({ ref: "person:9", kind: "person", recordId: 9 }));
  });

  it("keeps a deleted payer's records without a person profile ref", async () => {
    mocks.sql.mockResolvedValueOnce([
      payerRow(9, "Deleted", "USD", [{ id: 303, title: "Old lunch", date: "2026-10-03", amountCents: 3000 }]),
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "expense", measure: "paid_by",
    }));
    expect(outcome.refs.some((ref) => ref.kind === "person" && ref.recordId === 9)).toBe(false);
    expect(outcome.subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", amountCents: 3000 }),
    ]));
  });

  it("never emits a person ref for an inaccessible payment counterparty", async () => {
    mocks.sql.mockResolvedValueOnce([{
      match_count: 1,
      by_currency: [{ currency: "USD", count: 1, total_cents: 2000 }],
      all_refs: [{
        id: 31, payer_id: 1, payer_name: "Mia", recipient_id: 9, recipient_name: "Former",
        date: "2026-12-01", amount_cents: 2000, measure_cents: 2000, currency: "USD", group_id: 7, group_name: "Eaters",
      }],
    }]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "payment", measure: "total_spend",
    }));
    expect(outcome.ok).toBe(true);
    expect(outcome.refs.some((ref) => ref.kind === "person" && ref.recordId === 9)).toBe(false);
    expect(outcome.refs).toContainEqual(expect.objectContaining({ ref: "payment:31", kind: "payment" }));
  });

  it("keeps the real payer and recipient on an incoming summarize payment", async () => {
    mocks.sql.mockResolvedValueOnce([{
      match_count: 1,
      by_currency: [{ currency: "USD", count: 1, total_cents: 5000 }],
      all_refs: [{
        id: 40, payer_id: 2, payer_name: "Ben", recipient_id: 1, recipient_name: "Mia",
        date: "2026-12-01", amount_cents: 5000, measure_cents: 5000, currency: "USD", group_id: 7, group_name: "Eaters",
      }],
    }]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({
      kind: "payment", measure: "total_spend",
    }));
    const payment = (outcome.subjects ?? []).find((subject) => subject.kind === "record" && subject.recordKind === "payment");
    expect(payment).toMatchObject({
      kind: "record",
      recordKind: "payment",
      recordId: 40,
      payer: { id: 2, name: "Ben" },
      shares: [expect.objectContaining({ cents: 5000, person: expect.objectContaining({ id: 1, name: "Mia" }) })],
    });
  });
});

describe("draft essentials provenance", () => {
  const baseDraft = {
    title: "Pizza",
    amountCents: 2000,
    currency: "USD",
    date: "2026-12-04",
    payerId: 1,
    categoryId: null,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }],
  };

  it("refuses an invented payer and participant split when the user only supplied an amount", async () => {
    const outcome = await executeTool(
      context({ userText: "log an expense for $20" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Expense" })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
    expect(outcome.error).toContain("who paid");
    expect(outcome.error).toContain("who should split it");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("drafts an explicit pizza instruction with the viewer and Ben", async () => {
    const outcome = await executeTool(
      context({ userText: "I paid $20 for pizza, split with Ben" }),
      "propose_expense_draft",
      JSON.stringify(baseDraft)
    );
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ payerId: 1, participants: [{ userId: 1 }, { userId: 2 }] }),
    }));
  });

  it("drafts an explicit everyone split with all current members", async () => {
    const outcome = await executeTool(
      context({ userText: "$20 taxi, I paid, split equally with everyone" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Taxi",
        participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }],
      })
    );
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }] }),
    }));
  });

  it("keeps a receipt draft working when the receipt exists", async () => {
    const outcome = await executeTool(
      context({
        userText: "I paid, split with Ben",
        receiptNotes: ["receipt.png is an attached receipt image."],
      }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        sources: { title: "receipt", payer: "user", participants: "user" },
      })
    );
    expect(outcome.ok).toBe(true);
  });

  it("does not accept a receipt only a read tool returned", async () => {
    const outcome = await executeTool(
      context({
        userText: "log this receipt",
        getTurnSourceRefs: () => [{ ref: "receipt:9", groupId: 7 }],
      }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        sources: { title: "receipt", payer: "user", participants: "user" },
      })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
    expect(outcome.error).toContain("who paid");
    expect(outcome.error).toContain("who should split it");
  });

  it("rejects a receipt source that does not exist this turn", async () => {
    const outcome = await executeTool(
      context({ userText: "here is the receipt, I paid, split with Ben" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        sources: { title: "receipt", payer: "user", participants: "user" },
      })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
  });

  it("keeps an edit of the active draft working without repeating its essentials", async () => {
    mocks.loadActiveDraft.mockResolvedValueOnce({
      id: 8,
      fields: {
        title: "Dinner", amountCents: 2000, currency: "USD", date: "2026-12-04", payerId: 1,
        categoryId: null, notes: "", splitMethod: "equal", participants: [{ userId: 1 }, { userId: 2 }],
      },
    });
    const outcome = await executeTool(
      context({ userText: "make it $25" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", amountCents: 2500 })
    );
    expect(outcome.ok).toBe(true);
  });

  it("accepts a receipt source carried by the active draft", async () => {
    mocks.loadActiveDraft.mockResolvedValueOnce({
      id: 8,
      sourceRefs: [{ ref: "receipt:9", groupId: 7 }],
      fields: {
        title: "Dinner", amountCents: 2000, currency: "USD", date: "2026-12-04", payerId: 1,
        categoryId: null, notes: "", splitMethod: "equal", participants: [{ userId: 1 }, { userId: 2 }],
      },
    });
    mocks.sql.mockResolvedValueOnce([]).mockResolvedValueOnce([{ has_draft_receipt: true }]);
    const outcome = await executeTool(
      context({ userText: "make it $25" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        amountCents: 2500,
        sources: { title: "receipt", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(true);
  });

  it("never lets a vague new request inherit an unrelated active draft", async () => {
    mocks.loadActiveDraft.mockResolvedValueOnce({
      id: 8,
      fields: {
        title: "Dinner", amountCents: 2000, currency: "USD", date: "2026-12-04", payerId: 1,
        categoryId: null, notes: "", splitMethod: "equal", participants: [{ userId: 1 }, { userId: 2 }],
      },
    });
    const outcome = await executeTool(
      context({ userText: "add a $20 expense" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", sources: { title: "draft", payer: "draft", participants: "draft" } })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
    expect(outcome.error).toContain("who paid");
    expect(outcome.error).toContain("who should split it");
    expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
  });

  it("keeps explicit edits of the active draft working", async () => {
    mocks.loadActiveDraft.mockResolvedValue({
      id: 8,
      fields: {
        title: "Dinner", amountCents: 2000, currency: "USD", date: "2026-12-04", payerId: 1,
        categoryId: null, notes: "", splitMethod: "equal", participants: [{ userId: 1 }, { userId: 2 }],
      },
    });
    const amount = await executeTool(
      context({ userText: "make it $25" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", amountCents: 2500, sources: { title: "draft", payer: "draft", participants: "draft" } })
    );
    expect(amount.ok).toBe(true);
    const payer = await executeTool(
      context({ userText: "Ben paid instead on the draft" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", payerId: 2, sources: { title: "draft", payer: "user", participants: "draft" } })
    );
    expect(payer.ok).toBe(true);
    const participants = await executeTool(
      context({ userText: "split it with Cat too" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }], sources: { title: "draft", payer: "draft", participants: "draft" } })
    );
    expect(participants.ok).toBe(true);
  });

  const activeGroceries = () => mocks.loadActiveDraft.mockResolvedValue({
    id: 8,
    fields: {
      title: "Groceries", amountCents: 3000, currency: "USD", date: "2026-12-04", payerId: 1,
      categoryId: null, notes: "", splitMethod: "equal", participants: [{ userId: 1 }, { userId: 2 }],
    },
  });

  it("inherits the active draft when the current message refers to it", async () => {
    activeGroceries();
    const outcome = await executeTool(
      context({ userText: "make the groceries one $25 and add cat", currentMessage: "make the groceries one $25 and add cat" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        amountCents: 2500,
        participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }],
        sources: { title: "draft", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(true);
  });

  it.each(["Ben paid on the draft, not me", "no, the draft: Ben paid"])(
    "inherits the active draft title for a payer-only edit: %s",
    async (message) => {
      activeGroceries();
      const outcome = await executeTool(
        context({ userText: message, currentMessage: message }),
        "propose_expense_draft",
        JSON.stringify({
          ...baseDraft,
          title: "Groceries",
          payerId: 2,
          sources: { title: "draft", payer: "user", participants: "draft" },
        })
      );
      expect(outcome.ok).toBe(true);
    }
  );

  it("does not inherit the active draft for a no-amount message with no edit cue", async () => {
    activeGroceries();
    const outcome = await executeTool(
      context({ userText: "only Ben and me", currentMessage: "only Ben and me" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        sources: { title: "draft", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
  });

  it("does not inherit the active draft for lunch for Ben", async () => {
    activeGroceries();
    const outcome = await executeTool(
      context({ userText: "lunch for Ben", currentMessage: "lunch for Ben" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        sources: { title: "draft", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
  });

  it("inherits the active draft for a pronoun amount edit", async () => {
    activeGroceries();
    const outcome = await executeTool(
      context({ userText: "make it $25", currentMessage: "make it $25" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        amountCents: 2500,
        sources: { title: "draft", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(true);
  });

  it.each(["add a $20 expense", "log another $20", "$20 for taxi"])(
    "does not inherit the active draft for a new expense: %s",
    async (message) => {
      activeGroceries();
      const outcome = await executeTool(
        context({ userText: message, currentMessage: message }),
        "propose_expense_draft",
        JSON.stringify({
          ...baseDraft,
          title: "Groceries",
          amountCents: 2000,
          sources: { title: "draft", payer: "draft", participants: "draft" },
        })
      );
      expect(outcome.ok).toBe(false);
      expect(mocks.saveActiveDraft).not.toHaveBeenCalled();
    }
  );

  it("judges draft inheritance on the current message alone, not the history", async () => {
    activeGroceries();
    const outcome = await executeTool(
      context({
        userText: "$40 dinner, I paid, split it with Ben\nadd a $20 expense",
        currentMessage: "add a $20 expense",
      }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Groceries",
        amountCents: 2000,
        sources: { title: "draft", payer: "draft", participants: "draft" },
      })
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("what the expense was for");
  });

  it("accepts ordinary split and cover phrasings", async () => {
    const cover = await executeTool(
      context({ userText: "$20 dinner, it's on me, split it between the two of us" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", sources: { title: "user", payer: "user", participants: "user" } })
    );
    expect(cover.ok).toBe(true);
    const coverShort = await executeTool(
      context({ userText: "$20 dinner, I'll cover it, split with Ben" }),
      "propose_expense_draft",
      JSON.stringify({ ...baseDraft, title: "Dinner", sources: { title: "user", payer: "user", participants: "user" } })
    );
    expect(coverShort.ok).toBe(true);
    const four = await executeTool(
      context({
        userText: "$40 pizza for the four of us, I paid",
        memberIds: new Set([1, 2, 3, 4]),
        memberNames: new Map([[1, "Mia"], [2, "Ben"], [3, "Cat"], [4, "Lia"]]),
      }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "Pizza",
        amountCents: 4000,
        participants: [{ userId: 1 }, { userId: 2 }, { userId: 3 }, { userId: 4 }],
        sources: { title: "user", payer: "user", participants: "user" },
      })
    );
    expect(four.ok).toBe(true);
    const nonLatin = await executeTool(
      context({ userText: "I paid ¥1200 for 寿司, split with Ben" }),
      "propose_expense_draft",
      JSON.stringify({
        ...baseDraft,
        title: "寿司",
        amountCents: 1200,
        currency: "JPY",
        sources: { title: "user", payer: "user", participants: "user" },
      })
    );
    expect(nonLatin.ok).toBe(true);
  });
});

describe("ledger evidence subjects", () => {
  it("lists the direct payment behind an outside-group balance", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [{ groupId: null, groupName: null, currency: "USD", netCents: 500 }]],
    ]));
    mocks.sql.mockResolvedValueOnce([{ id: 2, display_name: "Ben", username: "ben" }]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([{
      id: 566, payer_id: 2, payer_name: "Ben", recipient_id: 1, recipient_name: "Mia",
      converted_cents: 500, currency: "USD", date: "2026-12-01",
    }]);
    mocks.sql.mockResolvedValueOnce([
      { id: 601, title: "Ben dinner", payer_id: 1, converted_cents: 3000, currency: "USD", date: "2026-12-02", share_user_ids: [1, 2] },
      { id: 602, title: "Cat dinner", payer_id: 1, converted_cents: 2000, currency: "USD", date: "2026-12-03", share_user_ids: [1, 3] },
    ]);
    const outcome = await executeTool(context(), "get_balances", "{}");
    expect(outcome.ok).toBe(true);
    const balance = (outcome.subjects ?? []).find((subject) => subject.kind === "balance");
    expect(balance).toMatchObject({
      kind: "balance",
      scope: "outside_groups",
      direction: "owes_you",
      amountCents: 500,
      contributing: expect.arrayContaining([
        expect.objectContaining({ kind: "payment", recordId: 566, href: "/people/2?payment=566" }),
        expect.objectContaining({ kind: "expense", recordId: 601, title: "Ben dinner" }),
      ]),
    });
    expect(balance?.kind === "balance" ? balance.contributing : []).toHaveLength(2);
    expect(JSON.stringify(balance)).not.toContain("Cat dinner");
  });

  it("distinguishes two members named Alex by username", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 5, group_id: 7, group_name: "Eaters", title: "Dinner", amount_cents: 3000,
      currency: "USD", converted_cents: 3000, unit_id: null, unit_name: null, date: "2026-12-04",
      payer_id: 1, payer_name: "Mia", payer_username: "mia", category_id: null, category_name: null,
      notes: "", split_method: "equal", itemized_tax_cents: 0, itemized_tip_cents: 0, updated_at: "x",
    }]);
    mocks.sql.mockResolvedValueOnce([
      { user_id: 1, display_name: "Mia", username: "mia", share_cents: 1000, raw_input: null },
      { user_id: 2, display_name: "Alex", username: "alex.chen", share_cents: 1000, raw_input: null },
      { user_id: 3, display_name: "Alex", username: "alex.lee", share_cents: 1000, raw_input: null },
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_record", JSON.stringify({ ref: "expense:5" }));
    const record = (outcome.subjects ?? [])[0];
    expect(record?.kind).toBe("record");
    if (record?.kind !== "record") return;
    expect((outcome.result as { evidenceSubjects: string }).evidenceSubjects).toBe(record.id);
    expect(record.shares.filter((share) => share.person.name === "Alex").map((share) => share.person.username).sort()).toEqual([
      "alex.chen",
      "alex.lee",
    ]);
  });

  it("marks Alex A as same-named even when only Alex A appears in the result", async () => {
    mocks.sql.mockResolvedValueOnce([{
      id: 5, group_id: 7, group_name: "Eaters", title: "Dinner", amount_cents: 3000,
      currency: "USD", converted_cents: 3000, unit_id: null, unit_name: null, date: "2026-12-04",
      payer_id: 1, payer_name: "Mia", payer_username: "mia", category_id: null, category_name: null,
      notes: "", split_method: "equal", itemized_tax_cents: 0, itemized_tip_cents: 0, updated_at: "x",
    }]);
    mocks.sql.mockResolvedValueOnce([
      { user_id: 1, display_name: "Mia", username: "mia", share_cents: 1000, raw_input: null },
      { user_id: 2, display_name: "Alex", username: "alex.chen", share_cents: 2000, raw_input: null },
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(
      context({ memberNames: new Map([[1, "Mia"], [2, "Alex"], [3, "Alex"]]) }),
      "get_record",
      JSON.stringify({ ref: "expense:5" })
    );
    const record = (outcome.subjects ?? [])[0];
    expect(record?.kind === "record" ? record.shares.find((share) => share.person.id === 2) : null)
      .toMatchObject({ person: { name: "Alex", username: "alex.chen" } });
  });

  it("gives both Alex balance subjects a username when two Alexes are visible", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: 2000 }]],
      [3, [{ groupId: 7, groupName: "Eaters", currency: "USD", netCents: 1000 }]],
    ]));
    mocks.sql.mockResolvedValueOnce([
      { id: 2, display_name: "Alex" },
      { id: 3, display_name: "Alex" },
    ]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(
      context({
        memberNames: new Map([[1, "Mia"], [2, "Alex"], [3, "Alex"]]),
        memberUsernames: new Map([[2, "alexa_x"], [3, "alexb_x"]]),
      }),
      "get_balances",
      "{}"
    );
    const balances = (outcome.subjects ?? []).filter((subject) => subject.kind === "balance");
    expect(balances.map((subject) => subject.kind === "balance" ? subject.person.username : null)).toEqual([
      "alexa_x",
      "alexb_x",
    ]);
  });
});


describe("ledger totals and hypothetical evidence", () => {
  it("emits per-currency totals that make a summed balance supported", async () => {
    mocks.friendObligations.mockResolvedValue(new Map([
      [2, [
        { groupId: 7, groupName: "Eaters", currency: "USD", netCents: -1250 },
        { groupId: 8, groupName: "Home", currency: "USD", netCents: -700 },
      ]],
    ]));
    mocks.sql.mockResolvedValueOnce([{ id: 2, display_name: "Ben", username: "ben" }]);
    mocks.sql.mockResolvedValueOnce([]);
    const outcome = await executeTool(context(), "get_balances", "{}");
    const subjects = outcome.subjects ?? [];
    const total = subjects.find((subject) => subject.kind === "aggregate" && subject.measure === "you_owe_total");
    expect(total).toMatchObject({ kind: "aggregate", measure: "you_owe_total", amountCents: 1950, currency: "USD", count: 1 });
  });

  it("emits a grand total for a paid_by summary", async () => {
    mocks.sql.mockResolvedValueOnce([{
      currency: "USD",
      payer_id: 2,
      payer_name: "Ben",
      count: 2,
      total_cents: 12000,
      refs: [
        { id: 14157, title: "Tie bus 5", date: "2026-12-01", amount_cents: 6000, group_id: 7, group_name: "Eaters" },
        { id: 14158, title: "Tie bus 6", date: "2026-12-02", amount_cents: 6000, group_id: 7, group_name: "Eaters" },
      ],
    }]);
    const outcome = await executeTool(
      context(),
      "summarize_records",
      JSON.stringify({ kind: "expense", measure: "paid_by" })
    );
    const subjects = outcome.subjects ?? [];
    expect(subjects).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "aggregate", measure: "total_spend", amountCents: 12000, currency: "USD", count: 2 }),
      expect.objectContaining({ kind: "aggregate", measure: "paid_by", amountCents: 12000, records: expect.arrayContaining([
        expect.objectContaining({ recordId: 14157 }),
        expect.objectContaining({ recordId: 14158 }),
      ]) }),
    ]));
    const grand = subjects.find((subject) => subject.kind === "aggregate" && subject.measure === "total_spend");
    expect(grand).toMatchObject({ kind: "aggregate", amountCents: 12000, currency: "USD", count: 2 });
  });

  it("lists only records with a viewer share in a your-share total", async () => {
    mocks.sql.mockResolvedValueOnce([{
      match_count: 2,
      by_currency: [{ currency: "USD", count: 2, total_cents: 3000, share_count: 1 }],
      all_refs: [
        { id: 1, title: "No share", date: "2026-12-01", amount_cents: 1000, measure_cents: 0, currency: "USD", group_id: 7, group_name: "Eaters", has_share: false },
        { id: 2, title: "Has share", date: "2026-12-02", amount_cents: 2000, measure_cents: 500, currency: "USD", group_id: 7, group_name: "Eaters", has_share: true },
      ],
    }]);
    const outcome = await executeTool(context(), "summarize_records", JSON.stringify({ kind: "expense", measure: "your_share" }));
    const total = (outcome.subjects ?? []).find((subject) => subject.kind === "aggregate" && subject.group === null);
    expect(total).toMatchObject({ kind: "aggregate", measure: "your_share", records: [expect.objectContaining({ recordId: 2 })] });
  });

  it("counts what_if current and hypothetical figures as read", async () => {
    mocks.sql.mockResolvedValue([
      { id: 7, name: "Eaters", currency: "USD", user_id: 1, display_name: "Mia", net_cents: -3834 },
      { id: 7, name: "Eaters", currency: "USD", user_id: 2, display_name: "Ben", net_cents: 3834 },
    ]);
    const outcome = await executeTool(context(), "what_if", JSON.stringify({
      payments: [{ fromUserId: 1, toUserId: 2, amountCents: 2000 }],
    }));
    expect(outcome.ok).toBe(true);
    const subjects = outcome.subjects ?? [];
    const current = subjects.find((subject) => subject.kind === "balance" && !subject.hypothetical);
    const hypothetical = subjects.find((subject) => subject.kind === "balance" && subject.hypothetical);
    expect(current).toMatchObject({ kind: "balance", amountCents: 3834, currency: "USD", direction: "you_owe" });
    expect(hypothetical).toMatchObject({
      kind: "balance", amountCents: 1834, currency: "USD", direction: "you_owe", hypothetical: true,
      person: expect.objectContaining({ id: 2, name: "Ben" }), group: expect.objectContaining({ id: 7, name: "Eaters" }),
    });
  });
});

describe("compose_answer structured facts", () => {
  const balance = {
    kind: "balance" as const, id: "b1", person: { id: 2, name: "Bob" },
    scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
    direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: null,
  };
  const lunch = {
    kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
    date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
    payer: { id: 2, name: "Bob" },
    shares: [{ person: { id: 1, name: "Alice" }, cents: 1200 }, { person: { id: 2, name: "Bob" }, cents: 2300 }],
    href: "/groups/7?expense=9", receiptHref: null,
  };

  it("rejects a declared direction that contradicts the balance", async () => {
    const ctx = context({ readSubjects: [balance] });
    const wrong = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance", personId: 2, direction: "owes_you", hypothetical: false }],
    }));
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toContain("direction");
    const right = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance", personId: 2, direction: "you_owe", hypothetical: false }],
    }));
    expect(right.ok).toBe(true);
    expect((right.result as { facts: string[] }).facts).toEqual(["You owe Bob $35.00 in Eaters."]);
  });

  it("defaults a balance claim to the subject's direction", async () => {
    const ctx = context({ readSubjects: [balance] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance", personId: 2, hypothetical: false }],
    }));
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { facts: string[] }).facts[0]).toBe("You owe Bob $35.00 in Eaters.");
  });

  it("rejects a balance claim that names the wrong person", async () => {
    const ctx = context({ readSubjects: [balance] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance", personId: 99, direction: "you_owe", hypothetical: false }],
    }));
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("person");
  });

  it("renders your share of a record", async () => {
    const ctx = context({ readSubjects: [lunch] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "expense:9", aspect: "share", personId: 1 }],
    }));
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { facts: string[] }).facts).toEqual([
      "Your share of Lunch (Dec 3, Eaters) was $12.00 of $35.00, paid by Bob.",
    ]);
  });

  it("names payer and recipient for a payment between two other people", async () => {
    const payment = {
      kind: "record" as const, id: "r20", recordKind: "payment", recordId: 20, title: "Payment to Carol",
      date: "2026-12-02", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 2000,
      payer: { id: 2, name: "Ben" }, shares: [{ person: { id: 3, name: "Carol" }, cents: 2000 }],
      href: "/groups/7?tab=balances&payment=20", receiptHref: null,
    };
    const ctx = context({ readSubjects: [payment] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({ facts: [{ subject: "payment:20", aspect: "total" }] }));
    expect((outcome.result as { facts: string[] }).facts).toEqual(["Ben paid Carol $20.00 on Dec 2 in Eaters."]);
  });

  it("renders the supporting records behind a balance as the reason", async () => {
    const withReason = {
      ...balance,
      contributing: [
        { kind: "expense", recordId: 9, title: "Lunch", href: "/groups/7?expense=9", amountCents: 3500, currency: "USD", date: "2026-12-03" },
        { kind: "payment", recordId: 12, title: "Payment from Bob", href: "/people/2?payment=12", amountCents: 500, currency: "USD", date: "2026-12-04" },
      ],
    };
    const ctx = context({ readSubjects: [withReason] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance", personId: 2, direction: "you_owe", hypothetical: false }, { subject: "b1", aspect: "reason" }],
    }));
    const facts = (outcome.result as { facts: string[] }).facts;
    expect(facts[0]).toBe("You owe Bob $35.00 in Eaters.");
    expect(facts[1]).toContain("Lunch, Dec 3: $35.00");
    expect(facts[1]).toContain("Payment from Bob, Dec 4: $5.00");
  });

  it("distinguishes same-priced records by date and group", async () => {
    const second = { ...lunch, id: "r10", recordId: 10, date: "2026-12-04" };
    const ctx = context({ readSubjects: [lunch, second] });
    const outcome = await executeTool(ctx, "compose_answer", JSON.stringify({
      facts: [{ subject: "expense:9", aspect: "total" }, { subject: "expense:10", aspect: "total" }],
    }));
    const facts = (outcome.result as { facts: string[] }).facts;
    expect(facts[0]).toContain("Lunch (Dec 3, Eaters)");
    expect(facts[1]).toContain("Lunch (Dec 4, Eaters)");
  });
});

describe("compose_answer contract and loaded shares", () => {
  it("accepts the documented defaults for balance and share claims", async () => {
    expect(() => validateToolArgs("compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance" }],
    }))).not.toThrow();
    const balance = {
      kind: "balance" as const, id: "b1", person: { id: 2, name: "Bob" },
      scope: "group" as const, group: { id: 7, name: "Eaters" }, currency: "USD",
      direction: "you_owe" as const, amountCents: 3500, contributing: [], groupBalancesHref: "/groups/7?tab=balances",
    };
    const deducted = await executeTool(context({ readSubjects: [balance] }), "compose_answer", JSON.stringify({
      facts: [{ subject: "b1", aspect: "balance" }],
    }));
    expect(deducted.ok).toBe(true);
    expect((deducted.result as { facts: string[] }).facts[0]).toBe("You owe Bob $35.00 in Eaters.");
  });

  it("hydrates missing shares before validating a share claim", async () => {
    const lunch = {
      kind: "record" as const, id: "r9", recordKind: "expense", recordId: 9, title: "Lunch",
      date: "2026-12-03", group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    };
    mocks.sql.mockResolvedValueOnce([{
      expense_id: 9, payer_id: 2, payer_name: "Bob", payer_username: "bob",
      share_user_id: 1, share_name: "Alice", share_username: "alice", share_cents: 1200,
    }]);
    const outcome = await executeTool(
      context({ readSubjects: [lunch] }),
      "compose_answer",
      JSON.stringify({ facts: [{ subject: "expense:9", aspect: "share" }] })
    );
    expect(outcome.ok).toBe(true);
    expect((outcome.result as { facts: string[] }).facts[0]).toBe(
      "Your share of Lunch (Dec 3, Eaters) was $12.00 of $35.00, paid by Bob."
    );
  });
});

describe("summarize payment direction", () => {
  it("keeps an incoming payment's real payer and recipient", async () => {
    mocks.sql.mockResolvedValueOnce([{
      match_count: 1,
      by_currency: [{ currency: "USD", count: 1, total_cents: 5000 }],
      all_refs: [{
        id: 20, payer_id: 2, payer_name: "Friend", recipient_id: 1, recipient_name: "You",
        date: "2026-12-04", amount_cents: 5000, measure_cents: 5000, currency: "USD",
        group_id: null, group_name: null,
      }],
    }]);
    const outcome = await executeTool(
      context({ memberIds: new Set([1, 2]), memberNames: new Map([[1, "You"], [2, "Friend"]]) }),
      "summarize_records",
      JSON.stringify({ kind: "payment", measure: "total_spend" })
    );
    expect(outcome.ok).toBe(true);
    const payment = (outcome.subjects ?? []).find((subject) => subject.kind === "record" && subject.recordKind === "payment");
    expect(payment).toMatchObject({
      kind: "record",
      recordKind: "payment",
      recordId: 20,
      payer: expect.objectContaining({ id: 2, name: "Friend" }),
      shares: [expect.objectContaining({ person: expect.objectContaining({ id: 1, name: "You" }) })],
    });
  });
});

describe("propose_expense_draft nickname and multi-turn receipt support", () => {
  it("matches unambiguous nickname and earlier conversation receipt", async () => {
    mocks.sql
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ has_message_receipt: true, has_draft_receipt: false }]);
    const outcome = await executeTool(
      context({
        viewerId: 833,
        memberIds: new Set([6, 824, 833]),
        memberNames: new Map([[6, "mitchmike"], [824, "airplane"], [833, "jeremy"]]),
        memberUsernames: new Map([[6, "mitchmike"], [824, "plane"], [833, "jorm"]]),
        userText: "Receipt attached\nairplane got chicken wings, me and mike shared everything else\nmike paid",
        currentMessage: "mike paid",
      }),
      "propose_expense_draft",
      JSON.stringify({
        title: "Dragon City",
        amountCents: 14954,
        currency: "USD",
        date: "2026-12-10",
        payerId: 6,
        splitMethod: "exact",
        participants: [
          { userId: 6, value: 8954 },
          { userId: 833, value: 4000 },
          { userId: 824, value: 2000 },
        ],
        sources: { title: "receipt", payer: "user", participants: "user" },
      })
    );
    expect(outcome.ok).toBe(true);
    expect(mocks.saveActiveDraft).toHaveBeenCalledTimes(1);
  });
});

describe("batched search, joined expense shares, and selective hydration", () => {
  it("runs all 14 search_records kind=all queries inside one read-only transaction", async () => {
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "all", query: "dinner" }));
    expect(outcome.ok).toBe(true);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.transaction.mock.calls[0][1]).toEqual({ readOnly: true });
    expect(mocks.sql).toHaveBeenCalledTimes(14);
  });

  it("loads expense shares and payers in one joined query after search_records", async () => {
    mocks.sql
      .mockResolvedValueOnce([expenseRow({ id: 5, title: "Dinner", total_count: 1 })])
      .mockResolvedValueOnce([
        { expense_id: 5, payer_id: 1, payer_name: "Mia", payer_username: "mia", share_user_id: 1, share_name: "Mia", share_username: "mia", share_cents: 1000 },
        { expense_id: 5, payer_id: 1, payer_name: "Mia", payer_username: "mia", share_user_id: 2, share_name: "Ben", share_username: "ben", share_cents: 1000 },
      ]);
    const outcome = await executeTool(context(), "search_records", JSON.stringify({ kind: "expense", query: "dinner" }));
    expect(outcome.ok).toBe(true);
    expect(mocks.sql).toHaveBeenCalledTimes(2);
    const subject = outcome.subjects?.[0];
    expect(subject).toMatchObject({
      kind: "record",
      recordId: 5,
      payer: { id: 1, name: "Mia" },
      shares: [
        { person: { id: 1, name: "Mia" }, cents: 1000 },
        { person: { id: 2, name: "Ben" }, cents: 1000 },
      ],
    });
  });

  it("skips hydrateSelectedSubjects when payer and shares are already populated", async () => {
    const hydrated = {
      kind: "record" as const,
      id: "r5",
      recordKind: "expense",
      recordId: 5,
      title: "Dinner",
      date: "2026-12-04",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 2000,
      payer: { id: 1, name: "Mia" },
      shares: [{ person: { id: 1, name: "Mia" }, cents: 1000 }],
      href: "/groups/7?expense=5",
      receiptHref: null,
    };
    const result = await hydrateSelectedSubjects(context(), [hydrated]);
    expect(result).toEqual([hydrated]);
    expect(mocks.sql).not.toHaveBeenCalled();
  });
});
