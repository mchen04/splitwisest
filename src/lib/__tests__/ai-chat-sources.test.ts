import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sql: Object.assign(vi.fn(), {
    transaction: vi.fn(async (run: unknown) => {
      const queries = typeof run === "function" ? run(mocks.sql) : run;
      return Promise.all(queries as Promise<unknown>[]);
    }),
  }),
}));

vi.mock("../db", () => ({ sql: mocks.sql }));

import { loadConversationMessages, loadMessageSources } from "../ai-expense-chat";

beforeEach(() => {
  vi.clearAllMocks();
});

function refs(count: number) {
  return Array.from({ length: count }, (_, index) => ({ ref: `expense:${index + 1}`, groupId: 7 }));
}

describe("message sources", () => {
  it("pages every stored evidence ref in order with a next cursor", async () => {
    let detailCall = 0;
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          source_refs: refs(55),
          evidence_refs: refs(55),
          ledger_check: {
            status: "checked",
            facts: [{
              text: "All matching records (USD, total spend): $55.00 across 55 records",
              scope: "aggregate",
              groupId: 7,
              groupName: "Orbit",
              informational: false,
              measure: "total_spend",
              aggregateCount: 55,
              memberRefs: refs(55).map((ref) => ref.ref),
              evidence: [],
            }],
            unverified: [],
          },
        }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve(Array.from({ length: 55 }, (_, index) => ({ id: index + 1, group_id: 7 })));
      }
      if (text.includes("SELECT e.id, e.title")) {
        detailCall++;
        const start = detailCall === 1 ? 1 : 51;
        const length = detailCall === 1 ? 50 : 5;
        return Promise.resolve(Array.from({ length }, (_, index) => ({
          id: start + index, title: `Orbit ${start + index}`, date: "2026-12-01",
          amount_cents: 100, currency: "USD",
        })));
      }
      return Promise.resolve([]);
    });
    const first = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(first.total).toBe(55);
    expect(first.contributorTotal).toBe(55);
    expect(first.contextTotal).toBe(0);
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toMatchObject({ ref: "expense:1", kind: "expense", label: "Orbit 1", date: "2026-12-01", amount: "1.00", currency: "USD", contributes: true });
    expect(first.next).toBe("expense:50");
    const second = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: first.next, timeZone: "UTC" });
    expect(second.total).toBe(55);
    expect(second.items.map((item) => item.ref)).toEqual(["expense:51", "expense:52", "expense:53", "expense:54", "expense:55"]);
    expect(second.next).toBeNull();
  });

  it("separates records counted in the checked figure from records used for context", async () => {
    const evidence = [
      { ref: "expense:1", groupId: 7 },
      { ref: "expense:2", groupId: 7 },
      { ref: "expense:3", groupId: 7 },
      { ref: "expense:4", groupId: 7 },
      { ref: "expense:5", groupId: 7 },
      { ref: "activity:10", groupId: 7 },
    ];
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: evidence,
          ledger_check: {
            status: "checked",
            facts: [{
              text: "All matching records (USD, total spend): $70.40 across 3 records",
              scope: "aggregate",
              groupId: 7,
              groupName: "Eaters",
              informational: false,
              measure: "total_spend",
              aggregateCount: 3,
              memberRefs: ["expense:3", "expense:4", "expense:5"],
              evidence: [],
            }],
            unverified: [],
          },
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([1, 2, 3, 4, 5].map((id) => ({ id, group_id: 7 })));
      }
      if (text.includes("SELECT e.id, e.title")) {
        return Promise.resolve([1, 2, 3, 4, 5].map((id) => ({
          id, title: `Orbit ${id}`, date: "2026-12-01", amount_cents: 100, currency: "USD",
        })));
      }
      if (text.includes("SELECT a.id, a.group_id FROM activity a")) {
        return Promise.resolve([{ id: 10, group_id: 7 }]);
      }
      if (text.includes("SELECT id, summary, created_at")) {
        return Promise.resolve([{ id: 10, summary: "Expense added", created_at: "2026-12-01T00:00:00Z" }]);
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page.total).toBe(6);
    expect(page.contributorTotal).toBe(3);
    expect(page.contextTotal).toBe(3);
    expect(page.items.filter((item) => item.contributes).map((item) => item.ref)).toEqual(["expense:3", "expense:4", "expense:5"]);
    expect(page.items.filter((item) => !item.contributes).map((item) => item.ref)).toEqual(["expense:1", "expense:2", "activity:10"]);
  });

  it("treats unmatched refs as context for legacy checks without memberRefs", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: refs(3),
          ledger_check: {
            status: "checked",
            facts: [{
              text: "All matching records (USD, total spend): $3.00 across 3 records",
              scope: "aggregate",
              groupId: 7,
              groupName: "Eaters",
              informational: false,
              measure: "total_spend",
              aggregateCount: 3,
              evidence: [],
            }],
            unverified: [],
          },
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([{ id: 1, group_id: 7 }, { id: 2, group_id: 7 }, { id: 3, group_id: 7 }]);
      }
      if (text.includes("SELECT e.id, e.title")) {
        return Promise.resolve([1, 2, 3].map((id) => ({
          id, title: `Orbit ${id}`, date: "2026-12-01", amount_cents: 100, currency: "USD",
        })));
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page.total).toBe(3);
    expect(page.contributorTotal).toBe(0);
    expect(page.contextTotal).toBe(3);
    expect(page.items.every((item) => !item.contributes)).toBe(true);
  });

  it("re-gates every call and hides a withheld message as not found", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{ id: 10, role: "assistant", source_refs: refs(2), evidence_refs: refs(2) }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([]);
      return Promise.resolve([]);
    });
    await expect(loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" }))
      .rejects.toMatchObject({ status: 404 });
  });

  it("formats timestamp sources in the viewer's zone", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10, role: "assistant",
          source_refs: [{ ref: "comment:9", groupId: 7 }],
          evidence_refs: [{ ref: "comment:9", groupId: 7 }],
        }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 9, group_id: 7 }]);
      if (text.includes("SELECT ec.id, e.group_id FROM expense_comments ec")) return Promise.resolve([{ id: 9, group_id: 7 }]);
      if (text.includes("SELECT c.id, left(c.body, 90) AS body, c.created_at")) {
        return Promise.resolve([{ id: 9, body: "Nice", created_at: "2026-12-06T04:49:00Z" }]);
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({
      conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "America/Los_Angeles",
    });
    expect(page.items[0]).toMatchObject({ ref: "comment:9", date: "2026-12-05" });
  });

  it("shows no sources for a legacy message without evidence refs", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{ id: 10, role: "assistant", source_refs: refs(2), evidence_refs: null }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([{ id: 1, group_id: 7 }, { id: 2, group_id: 7 }]);
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page).toEqual({ total: 0, contributorTotal: 0, contextTotal: 0, items: [], next: null });
  });

  it("keeps only the evidence refs that are still readable", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10, role: "assistant",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: refs(3),
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([{ id: 1, group_id: 7 }, { id: 3, group_id: 7 }]);
      }
      if (text.includes("SELECT e.id, e.title")) {
        return Promise.resolve([
          { id: 1, title: "One", date: "2026-12-01", amount_cents: 100, currency: "USD" },
          { id: 3, title: "Three", date: "2026-12-01", amount_cents: 100, currency: "USD" },
        ]);
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page.total).toBe(2);
    expect(page.items.map((item) => item.ref)).toEqual(["expense:1", "expense:3"]);
  });

  it("counts both repeated-title records as contributors from the stored check", async () => {
    const subject = (id: number, payerId: number, payerName: string) => ({
      kind: "record" as const,
      id: `r${id}`,
      recordKind: "expense",
      recordId: id,
      title: "Harbor Lights Diner",
      date: "2026-12-04",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 4637,
      payer: { id: payerId, name: payerName },
      shares: [],
      href: `/groups/7?expense=${id}`,
      receiptHref: null,
    });
    const subjects = [subject(101, 1, "Mia"), subject(102, 4, "Lia")];
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: [{ ref: "expense:101", groupId: 7 }, { ref: "expense:102", groupId: 7 }],
          ledger_check: {
            version: 2,
            subjects,
            hiddenCount: 0,
            unsupported: [],
          },
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve([{ id: 101, group_id: 7 }, { id: 102, group_id: 7 }]);
      }
      if (text.includes("SELECT e.id, e.title")) {
        return Promise.resolve([
          { id: 101, title: "Harbor Lights Diner", date: "2026-12-04", amount_cents: 4637, currency: "USD" },
          { id: 102, title: "Harbor Lights Diner", date: "2026-12-04", amount_cents: 4637, currency: "USD" },
        ]);
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page.total).toBe(2);
    expect(page.contributorTotal).toBe(2);
    expect(page.contextTotal).toBe(0);
    expect(page.items.every((item) => item.contributes)).toBe(true);
  });
});

describe("message payload source count", () => {
  it("reports the readable number of evidence refs on an assistant message", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("FROM ai_chat_messages m")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "Orbit", status: "complete", created_at: "2026-12-06T00:00:00Z",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: [{ ref: "expense:5", groupId: 7 }],
          ledger_check: {
            status: "checked",
            facts: [{
              text: "Dinner in Eaters: $1.00",
              scope: "record",
              groupId: 7,
              groupName: "Eaters",
              informational: false,
              evidence: [{ kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5, groupId: 7, groupName: "Eaters" }],
            }],
            unverified: [],
          },
          app_event: null,
          client_request_id: null, claim_expires_at: null, request_state: null,
          evidence_links: [], proposal_draft_id: null, proposal_state: null, proposal_draft_json: null,
          proposal_json: null, proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
          attachments: [],
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve([{ id: 5, group_id: 7 }]);
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].sourceCount).toBe(1);
    expect(page.messages[0].contributorSourceCount).toBe(1);
    expect(page.messages[0].contextSourceCount).toBe(0);
  });

  it("is zero for a reply that made no tool calls after a large history", async () => {
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("FROM ai_chat_messages m")) {
        return Promise.resolve([{
          id: 10, role: "assistant", body: "blueberry", status: "complete", created_at: "2026-12-06T00:00:00Z",
          source_refs: refs(96),
          evidence_refs: [],
          ledger_check: null, app_event: null,
          client_request_id: null, claim_expires_at: null, request_state: null,
          evidence_links: [], proposal_draft_id: null, proposal_state: null, proposal_draft_json: null,
          proposal_json: null, proposal_expense_id: null, proposal_superseded: null, proposal_saved: null,
          attachments: [],
        }]);
      }
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve(refs(96).map((ref) => ({ id: Number(ref.ref.split(":")[1]), group_id: 7 })));
      }
      return Promise.resolve([]);
    });
    const page = await loadConversationMessages(4, 7, 1, 50);
    expect(page.messages[0].sourceCount).toBe(0);
  });
});


describe("aggregate contributor sources", () => {
  it("counts every record summed by an aggregate subject", async () => {
    const records = Array.from({ length: 55 }, (_, index) => ({
      kind: "expense",
      recordId: index + 1,
      title: `Orbit note ${String(index + 1).padStart(2, "0")}`,
      href: `/groups/23?expense=${index + 1}`,
      amountCents: 100 + index + 1,
      currency: "USD",
    }));
    mocks.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT id, role, source_refs, evidence_refs")) {
        return Promise.resolve([{
          id: 10,
          role: "assistant",
          source_refs: [{ ref: "group:7", groupId: 7 }],
          evidence_refs: records.map((record) => ({ ref: `expense:${record.recordId}`, groupId: 23 })),
          ledger_check: {
            version: 2,
            subjects: [{
              kind: "aggregate",
              id: "a7040",
              measure: "total_spend",
              payer: null,
              scope: "all",
              group: { id: 23, name: "Orbit" },
              currency: "USD",
              amountCents: 7040,
              count: 55,
              records,
            }],
            hiddenCount: 0,
            unsupported: [],
          },
        }]);
      }
      if (text.includes("SELECT g.id FROM groups g")) return Promise.resolve([{ id: 7 }]);
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) {
        return Promise.resolve(records.map((record) => ({ id: record.recordId, group_id: 23 })));
      }
      if (text.includes("SELECT e.id, e.title")) {
        return Promise.resolve(records.map((record) => ({
          id: record.recordId, title: record.title, date: "2026-11-20", amount_cents: record.amountCents, currency: "USD",
        })));
      }
      return Promise.resolve([]);
    });
    const page = await loadMessageSources({ conversationId: 4, groupId: 7, viewerId: 1, messageId: 10, after: null, timeZone: "UTC" });
    expect(page.total).toBe(55);
    expect(page.contributorTotal).toBe(55);
    expect(page.contextTotal).toBe(0);
    expect(page.items.every((item) => item.contributes)).toBe(true);
  });
});
