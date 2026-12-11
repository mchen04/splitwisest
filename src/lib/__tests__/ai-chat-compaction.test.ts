import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn();
  Object.assign(sql, { transaction });
  return { sql, transaction };
});

vi.mock("../db", () => ({ sql: db.sql }));

import {
  MAX_SUMMARY_CHARS,
  buildCompactionSummary,
  compactionConfig,
  loadLatestCompaction,
  maybeCompactConversation,
  parseCompactionSummary,
  sanitizeIntentText,
} from "../ai-chat-compaction";

const members = [
  { id: 1, displayName: "Ada", username: "ada" },
  { id: 2, displayName: "Ben", username: "ben" },
  { id: 3, displayName: "Cy", username: "cy" },
];

type Tx = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;

function installTransaction(responses: unknown[][]) {
  const queue = [...responses];
  const statements: string[] = [];
  const values: unknown[][] = [];
  const tx: Tx = (strings, ...args) => {
    statements.push(strings.join("?"));
    values.push(args);
    return Promise.resolve(queue.shift() ?? []);
  };
  db.transaction.mockImplementation((fn: (inner: Tx) => Promise<unknown>[]) => Promise.all(fn(tx)));
  return { statements, values };
}

function compactionRow(version: number, through: number, summary: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    id: version,
    version,
    through_message_id: through,
    summary_json: {
      schemaVersion: 1,
      activeTopic: "general",
      lastCounterpartyUserId: null,
      openIntent: "",
      userNotes: [],
      ...summary,
    },
    summary_chars: 90,
    source_message_count: 3,
    source_chars: 900,
    created_at: "2026-12-05T00:00:00Z",
    ...extra,
  };
}

beforeEach(() => {
  db.sql.mockReset();
  db.transaction.mockReset();
  vi.stubEnv("AI_CHAT_COMPACT_MIN_MESSAGES", "2");
  vi.stubEnv("AI_CHAT_RECENT_WINDOW_MESSAGES", "2");
  vi.stubEnv("AI_CHAT_COMPACT_TRIGGER_CHARS", "100000");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("compaction configuration", () => {
  it("uses safe defaults", () => {
    expect(compactionConfig({})).toEqual({ triggerChars: 16000, minMessages: 20, recentWindow: 10 });
  });

  it("reads bounded positive overrides", () => {
    expect(compactionConfig({
      AI_CHAT_COMPACT_TRIGGER_CHARS: "1200",
      AI_CHAT_COMPACT_MIN_MESSAGES: "5",
      AI_CHAT_RECENT_WINDOW_MESSAGES: "3",
    })).toEqual({ triggerChars: 1200, minMessages: 5, recentWindow: 3 });
    expect(compactionConfig({
      AI_CHAT_COMPACT_TRIGGER_CHARS: "-1",
      AI_CHAT_COMPACT_MIN_MESSAGES: "nope",
      AI_CHAT_RECENT_WINDOW_MESSAGES: "0",
    })).toEqual({ triggerChars: 16000, minMessages: 20, recentWindow: 10 });
  });
});

describe("summary construction", () => {
  it("strips money, record links, and figures before persisting", () => {
    const summary = buildCompactionSummary({
      previous: null,
      viewerId: 1,
      members,
      messages: [
        { role: "user", body: "I paid $12.34 for dinner at /groups/7?expense=5" },
        { role: "assistant", body: "You owe Ben $99.99" },
        { role: "user", body: "Why do I owe Ben 100 USD?" },
      ],
    });
    const json = JSON.stringify(summary);
    expect(json).not.toContain("$");
    expect(json).not.toContain("99.99");
    expect(json).not.toContain("12.34");
    expect(json).not.toContain("100 USD");
    expect(json).not.toContain("/groups/7");
    expect(summary.activeTopic).toBe("debt_explanation");
    expect(summary.lastCounterpartyUserId).toBe(2);
    expect(summary.openIntent).toContain("Why do I owe Ben");
  });

  it("ignores assistant balance claims", () => {
    const summary = buildCompactionSummary({
      previous: null,
      viewerId: 1,
      members,
      messages: [{ role: "assistant", body: "Ben owes you $50.00" }],
    });
    expect(summary.activeTopic).toBe("general");
    expect(summary.lastCounterpartyUserId).toBeNull();
    expect(summary.userNotes).toEqual([]);
  });

  it("marks a mixed-word expense report as an expense entry", () => {
    const summary = buildCompactionSummary({
      previous: null,
      viewerId: 1,
      members,
      messages: [{ role: "user", body: "I paid $30 for dinner, Ben owes me $15" }],
    });
    expect(summary.activeTopic).toBe("expense_entry");
    expect(summary.lastCounterpartyUserId).toBe(2);
  });

  it("keeps no record details from an obsolete assistant debt answer", () => {
    const summary = buildCompactionSummary({
      previous: null,
      viewerId: 1,
      members,
      messages: [
        { role: "user", body: "Why do I owe Ben?" },
        { role: "assistant", body: "Dinner on 2026-12-01: you owe Ben $12.34. See /groups/7?expense=5." },
        { role: "user", body: "Thanks" },
      ],
    });
    const json = JSON.stringify(summary);
    expect(json).not.toContain("/groups/");
    expect(json).not.toContain("Dinner");
    expect(summary.openIntent).not.toMatch(/\d/);
    for (const note of summary.userNotes) expect(note).not.toMatch(/\d/);
    expect(summary.activeTopic).toBe("debt_explanation");
    expect(summary.lastCounterpartyUserId).toBe(2);
    expect(summary.openIntent).toBe("Thanks");
  });

  it("keeps a protected counterparty only while they remain a member", () => {
    const previous = {
      schemaVersion: 1 as const,
      activeTopic: "debt_explanation" as const,
      lastCounterpartyUserId: 2,
      openIntent: "why do I owe",
      userNotes: [],
    };
    expect(buildCompactionSummary({
      previous,
      viewerId: 1,
      members,
      messages: [{ role: "user", body: "how much now?" }],
    }).lastCounterpartyUserId).toBe(2);
    expect(buildCompactionSummary({
      previous,
      viewerId: 1,
      members: members.filter((member) => member.id !== 2),
      messages: [{ role: "user", body: "how much now?" }],
    }).lastCounterpartyUserId).toBeNull();
  });

  it("bounds notes and the whole summary", () => {
    const messages = Array.from({ length: 12 }, (_, index) => ({
      role: "user" as const,
      body: `note ${index} about the group expenses and what we should record next `.repeat(12),
    }));
    const summary = buildCompactionSummary({ previous: null, viewerId: 1, members, messages });
    expect(summary.userNotes.length).toBeLessThanOrEqual(4);
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(MAX_SUMMARY_CHARS);
    for (const note of summary.userNotes) expect(note.length).toBeLessThanOrEqual(160);
  });

  it("sanitizes currency and identifiers", () => {
    expect(sanitizeIntentText("Paid 45.00 EUR for #123 at https://example.com/x")).toBe(
      "Paid [amount] for #[n] at [link]"
    );
    expect(sanitizeIntentText("Harbor Lights Diner $46.38")).toBe("Harbor Lights Diner [amount]");
  });

  it("rejects malformed stored summaries", () => {
    expect(parseCompactionSummary(null)).toBeNull();
    expect(parseCompactionSummary({ schemaVersion: 2 })).toBeNull();
    expect(parseCompactionSummary({ schemaVersion: 1, activeTopic: "other" })).toBeNull();
    expect(parseCompactionSummary({ schemaVersion: 1, activeTopic: "general" })).toEqual({
      schemaVersion: 1,
      activeTopic: "general",
      lastCounterpartyUserId: null,
      openIntent: "",
      userNotes: [],
    });
  });
});

describe("automatic compaction", () => {
  it("leaves short threads alone", async () => {
    const { statements } = installTransaction([
      [],
      [],
      [
        { id: 1, role: "user", body: "hi", chars: 2 },
        { id: 2, role: "assistant", body: "hello", chars: 5 },
      ],
    ]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 3,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(false);
    expect(result.latest).toBeNull();
    expect(db.sql).not.toHaveBeenCalled();
    expect(statements.some((statement) => statement.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it("persists a versioned summary of only the older messages", async () => {
    const { statements, values } = installTransaction([
      [],
      [],
      [
        { id: 1, role: "user", body: "I paid $12.34 for dinner", chars: 25 },
        { id: 2, role: "assistant", body: "Ready to record", chars: 15 },
        { id: 3, role: "user", body: "Why do I owe Ben $5?", chars: 20 },
        { id: 4, role: "assistant", body: "recent", chars: 6 },
        { id: 5, role: "user", body: "recent", chars: 6 },
      ],
      [],
      [compactionRow(1, 3)],
    ]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 6,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(true);
    expect(result.latest).toMatchObject({ version: 1, throughMessageId: 3 });
    expect(db.transaction).toHaveBeenCalledTimes(2);
    const insertValues = values[4];
    const summaryJson = insertValues.find((value) => typeof value === "string" && value.includes("schemaVersion")) as string;
    expect(summaryJson).toBeTruthy();
    expect(summaryJson).not.toContain("12.34");
    expect(summaryJson).not.toContain("$5");
    expect(summaryJson).toContain("debt_explanation");
    const insertStatement = statements[4];
    expect(statements[3]).toContain("pg_advisory_xact_lock");
    expect(values[3]).toEqual([781161, 4]);
    expect(insertStatement).toContain("COALESCE((SELECT max(version) FROM ai_chat_compactions");
    expect(insertStatement).toContain("ON CONFLICT (conversation_id, version) DO NOTHING");
    expect(statements.join("\n")).not.toContain("DELETE");
    expect(statements.join("\n")).not.toContain("UPDATE ai_chat_messages");
  });

  it("stores the union of the summarized messages' source refs with the summary", async () => {
    installTransaction([
      [],
      [],
      [
        { id: 1, role: "assistant", body: "a", chars: 1, source_refs: [{ ref: "message:9", groupId: 7 }] },
        { id: 2, role: "user", body: "b", chars: 1 },
        { id: 3, role: "assistant", body: "c", chars: 1, source_refs: [{ ref: "comment:10", groupId: 7 }] },
        { id: 4, role: "user", body: "recent", chars: 6 },
        { id: 5, role: "user", body: "recent", chars: 6 },
      ],
      [],
      [compactionRow(1, 3, {}, { source_refs: [{ ref: "message:9", groupId: 7 }, { ref: "comment:10", groupId: 7 }] })],
    ]);
    db.sql.mockResolvedValueOnce([{ id: "10", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "9", channel: "group", group_id: "7" }]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 6,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(true);
    expect(result.latest?.sourceRefs).toEqual([
      { ref: "message:9", groupId: 7 },
      { ref: "comment:10", groupId: 7 },
    ]);
  });

  it("derives legacy assistant source refs from evidence links when source_refs is null", async () => {
    const { values } = installTransaction([
      [],
      [],
      [
        {
          id: 1, role: "assistant", body: "a", chars: 1, source_refs: null,
          evidence_links: [{ kind: "expense", label: "Coffee", href: "/groups/7?expense=21", recordId: 21 }],
        },
        { id: 2, role: "user", body: "b", chars: 1 },
        { id: 3, role: "assistant", body: "c", chars: 1, source_refs: null, evidence_links: [] },
        { id: 4, role: "user", body: "recent", chars: 6 },
        { id: 5, role: "user", body: "recent", chars: 6 },
      ],
      [],
      [compactionRow(1, 3)],
    ]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 6,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(true);
    const insertValues = values[4];
    const refsJson = insertValues.find((value) => typeof value === "string" && value.includes("expense:21")) as string;
    expect(refsJson).toBeTruthy();
    expect(JSON.parse(refsJson)).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:21", groupId: 7 },
    ]));
  });

  it("drops a stored summary whose dependency the viewer can no longer read", async () => {
    installTransaction([
      [],
      [compactionRow(1, 5, {}, { source_refs: [{ ref: "message:9", groupId: 7 }] })],
      [
        { id: 6, role: "user", body: "a", chars: 1 },
        { id: 7, role: "assistant", body: "b", chars: 1 },
      ],
    ]);
    db.sql.mockResolvedValueOnce([]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 8,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(false);
    expect(result.latest).toBeNull();
  });

  it("increments the version after an existing compaction", async () => {
    const { values } = installTransaction([
      [],
      [compactionRow(2, 10)],
      [
        { id: 11, role: "user", body: "a", chars: 1 },
        { id: 12, role: "assistant", body: "b", chars: 1 },
        { id: 13, role: "user", body: "c", chars: 1 },
        { id: 14, role: "assistant", body: "d", chars: 1 },
      ],
      [],
      [compactionRow(3, 12)],
    ]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 15,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(true);
    expect(result.latest?.version).toBe(3);
    expect(result.latest?.throughMessageId).toBe(12);
    expect(values[4]).toContain(2);
  });

  it("is idempotent when a concurrent turn already wrote the version", async () => {
    installTransaction([
      [],
      [],
      [
        { id: 1, role: "user", body: "a", chars: 1 },
        { id: 2, role: "assistant", body: "b", chars: 1 },
        { id: 3, role: "user", body: "c", chars: 1 },
        { id: 4, role: "assistant", body: "d", chars: 1 },
      ],
      [],
      [],
    ]);
    db.sql.mockResolvedValueOnce([compactionRow(1, 2)]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 5,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(false);
    expect(result.latest?.version).toBe(1);
    expect(result.latest?.throughMessageId).toBe(2);
  });

  it("returns the winner when another turn compacts during the transition", async () => {
    const { values } = installTransaction([
      [],
      [compactionRow(1, 2)],
      [
        { id: 3, role: "user", body: "a", chars: 1 },
        { id: 4, role: "assistant", body: "b", chars: 1 },
        { id: 5, role: "user", body: "c", chars: 1 },
        { id: 6, role: "assistant", body: "d", chars: 1 },
      ],
      [],
      [],
    ]);
    db.sql.mockResolvedValueOnce([compactionRow(2, 5)]);
    const result = await maybeCompactConversation({
      conversationId: 4,
      currentUserMessageId: 7,
      viewerId: 1,
      groupId: 7,
      groupName: "Eaters",
      members,
    });
    expect(result.compactedThisTurn).toBe(false);
    expect(result.latest).toMatchObject({ version: 2, throughMessageId: 5 });
    expect(values[4]).toContain(1);
    expect(values[4]).toContain(4);
  });
});

describe("latest compaction loading", () => {
  it("never returns a legacy summary with NULL source refs", async () => {
    db.sql.mockResolvedValueOnce([{
      id: 1,
      version: 1,
      through_message_id: 3,
      summary_json: { schemaVersion: 1, activeTopic: "general", lastCounterpartyUserId: null, openIntent: "", userNotes: [] },
      source_refs: null,
      summary_chars: 10,
      source_message_count: 2,
      source_chars: 20,
      created_at: "2026-12-06T00:00:00Z",
    }]);
    await expect(loadLatestCompaction(4)).resolves.toBeNull();
  });

  it("parses a stored summary", async () => {
    db.sql.mockResolvedValueOnce([compactionRow(4, 9, { activeTopic: "debt_explanation", lastCounterpartyUserId: 2 })]);
    const latest = await loadLatestCompaction(4);
    expect(latest?.version).toBe(4);
    expect(latest?.summary.activeTopic).toBe("debt_explanation");
    expect(latest?.summary.lastCounterpartyUserId).toBe(2);
  });

  it("ignores an unreadable summary", async () => {
    db.sql.mockResolvedValueOnce([{ ...compactionRow(4, 9), summary_json: { schemaVersion: 9 } }]);
    expect(await loadLatestCompaction(4)).toBeNull();
  });
});

describe("summary counterparty resolution", () => {
  const previous = {
    schemaVersion: 1 as const,
    activeTopic: "debt_explanation" as const,
    lastCounterpartyUserId: 3,
    openIntent: "",
    userNotes: [],
  };

  it("prefers a member named in newer messages over the stored counterparty", () => {
    const summary = buildCompactionSummary({
      previous,
      messages: [
        { role: "user", body: "Why do I owe Ben?" },
        { role: "assistant", body: "Here is why." },
        { role: "user", body: "Thanks" },
      ],
      members,
      viewerId: 1,
    });
    expect(summary.lastCounterpartyUserId).toBe(2);
  });

  it("keeps the stored counterparty when newer messages name nobody", () => {
    const summary = buildCompactionSummary({
      previous,
      messages: [{ role: "user", body: "Break that down" }],
      members,
      viewerId: 1,
    });
    expect(summary.lastCounterpartyUserId).toBe(3);
  });

  it("does not reuse a stored counterparty when the latest message is ambiguous", () => {
    const summary = buildCompactionSummary({
      previous,
      messages: [{ role: "user", body: "Ben and Cy?" }],
      members,
      viewerId: 1,
    });
    expect(summary.lastCounterpartyUserId).toBeNull();
  });

  it("drops a stored counterparty who is no longer a member", () => {
    const summary = buildCompactionSummary({
      previous,
      messages: [{ role: "user", body: "Break that down" }],
      members: members.filter((member) => member.id !== 3),
      viewerId: 1,
    });
    expect(summary.lastCounterpartyUserId).toBeNull();
  });

  it("never compacts past an unconfirmed receipt message", async () => {
    const oldEnv = { ...process.env };
    process.env.AI_CHAT_COMPACT_MIN_MESSAGES = "2";
    process.env.AI_CHAT_COMPACT_RECENT_WINDOW_MESSAGES = "2";
    process.env.AI_CHAT_COMPACT_TRIGGER_CHARS = "100";
    try {
      const msgs = [
        { id: 1, role: "user", body: "old question 1", chars: 20, has_receipt: false, is_confirmed: false },
        { id: 2, role: "assistant", body: "old answer 1", chars: 20, has_receipt: false, is_confirmed: false },
        { id: 3, role: "user", body: "Receipt attached", chars: 20, has_receipt: true, is_confirmed: false },
        { id: 4, role: "assistant", body: "Dragon City $149.54", chars: 20, has_receipt: false, is_confirmed: false },
        { id: 5, role: "user", body: "split 1", chars: 20, has_receipt: false, is_confirmed: false },
        { id: 6, role: "assistant", body: "who paid?", chars: 20, has_receipt: false, is_confirmed: false },
      ];
      db.transaction
        .mockResolvedValueOnce([[], [], msgs])
        .mockResolvedValueOnce([[], [{
          id: 9, version: 1, through_message_id: 2,
          summary_json: { schemaVersion: 1, activeTopic: "general", lastCounterpartyUserId: null, openIntent: "old question [n]", userNotes: ["old question [n]"] },
          source_refs: [], summary_chars: 110, source_message_count: 2, source_chars: 40, created_at: "2026-12-10T00:00:00Z",
        }]]);
      const result = await maybeCompactConversation({
        conversationId: 7,
        currentUserMessageId: 10,
        viewerId: 1,
        groupId: 6,
        groupName: "Eaters",
        members,
      });
      expect(result.compactedThisTurn).toBe(true);
      expect(result.latest?.throughMessageId).toBe(2);
    } finally {
      process.env = oldEnv;
    }
  });
});
