import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const sql = vi.fn();
  const transaction = vi.fn(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
  Object.assign(sql, { transaction });
  return { sql, transaction };
});
vi.mock("../db", () => ({ sql: db.sql }));

import {
  accessibleRefs,
  collectRefs,
  mergeMessageLinks,
  namedRecordLinks,
  parseRef,
  parseSourceRefList,
  refInfo,
  renderAnswerMarkers,
  resolveStoredSourceRefs,
  scanSourceRefs,
  sourceRefsAccessible,
  sourceRefsBatchAccessible,
  sourceRefsFromEvidenceLinks,
  storedLinkRef,
  type RefInfo,
} from "../ai-answer-links";

function namedLinks(answer: string, refs: RefInfo[], accessible: string[]) {
  const allowed = new Set(accessible);
  return mergeMessageLinks([], [], allowed, 12, namedRecordLinks(answer, refs, allowed, 12));
}

describe("answer-named records", () => {
  it("links the group message the answer quotes", () => {
    const links = namedLinks(
      "Yes. Ben brought it up once in the Eaters group chat, and that was the only message that mentioned it.\n\n- Ben, 2026-12-06: \"meet at the lighthouse cafe before brunch\"",
      [{
        ref: "message:93", kind: "message", label: "Message in Eaters (2026-12-06)",
        href: "/groups/17?tab=chat&message=93", recordId: 93, groupId: 17, groupName: "Eaters",
        body: "meet at the lighthouse cafe before brunch",
      }],
      ["message:93"]
    );
    expect(links).toEqual([{
      kind: "message", label: "Message in Eaters (2026-12-06)",
      href: "/groups/17?tab=chat&message=93", recordId: 93, groupId: 17, groupName: "Eaters",
    }]);
  });

  it("links a quoted direct message to the friend conversation", () => {
    const links = namedLinks(
      "Ben sent you a direct message about it on 2026-12-06: \"i still have your marmalade jar\"",
      [{
        ref: "message:94", kind: "message", label: "Message with Ben (2026-12-06)",
        href: "/chat/27?message=94", recordId: 94, groupId: null,
        body: "i still have your marmalade jar",
      }],
      ["message:94"]
    );
    expect(links.map((link) => link.href)).toEqual(["/chat/27?message=94"]);
  });

  it("links a named recurring expense and a named unit", () => {
    const recurring = namedLinks(
      "Eaters has one recurring expense set up:\n\n- Weekly kombucha is $12.00 USD every week.",
      [{
        ref: "recurring:5", kind: "recurring", label: "Weekly kombucha (weekly, active)",
        href: "/groups/17?recurring=5", recordId: 5, groupId: 17, groupName: "Eaters",
        title: "Weekly kombucha",
      }],
      ["recurring:5"]
    );
    expect(recurring.map((link) => link.href)).toEqual(["/groups/17?recurring=5"]);
    const unit = namedLinks(
      "Yes. The Home group has a unit called Apartment 4B.",
      [{
        ref: "unit:5", kind: "unit", label: "Apartment 4B (unit)",
        href: "/groups/19?tab=balances&unit=5", recordId: 5, groupId: 19, groupName: "Home",
        name: "Apartment 4B",
      }, {
        ref: "group:19", kind: "group", label: "Home",
        href: "/groups/19?tab=balances", recordId: 19, groupId: 19, groupName: "Home",
      }],
      ["unit:5", "group:19"]
    );
    expect(unit.map((link) => link.href)).toEqual([
      "/groups/19?tab=balances&unit=5",
      "/groups/19?tab=balances",
    ]);
  });

  it("links only the quoted direct message, not every scanned message", () => {
    const links = namedLinks(
      "In a direct message on 2026-12-06, Zoe said she \"found the walrus figurine you wanted\".",
      [{
        ref: "message:97", kind: "message", label: "Message with Zoe (2026-12-06)",
        href: "/chat/31?message=97", recordId: 97, groupId: null,
        body: "found the walrus figurine you wanted",
      }, {
        ref: "message:96", kind: "message", label: "Message with Zoe (2026-12-05)",
        href: "/chat/31?message=96", recordId: 96, groupId: null,
        body: "did you see the game last night",
      }],
      ["message:97", "message:96"]
    );
    expect(links.map((link) => link.href)).toEqual(["/chat/31?message=97"]);
  });
});

describe("message link chips", () => {
  it("distinguishes two records with the checked payer instead of repeating one label", () => {
    const facts = [
      {
        evidence: [{
          kind: "expense", label: "Harbor Lights Diner, paid by Mia (2026-12-04)",
          href: "/groups/7?expense=2721", recordId: 2721, groupId: 7, groupName: "Eaters",
        }],
      },
      {
        evidence: [{
          kind: "expense", label: "Harbor Lights Diner, paid by Lia (2026-12-04)",
          href: "/groups/7?expense=2722", recordId: 2722, groupId: 7, groupName: "Eaters",
        }],
      },
    ];
    const markers = [
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2721", recordId: 2721, groupId: 7, groupName: "Eaters" },
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2722", recordId: 2722, groupId: 7, groupName: "Eaters" },
    ];
    const links = mergeMessageLinks(markers, facts, new Set(["expense:2721", "expense:2722"]));
    expect(links.map((link) => link.label)).toEqual([
      "Harbor Lights Diner, paid by Mia (2026-12-04)",
      "Harbor Lights Diner, paid by Lia (2026-12-04)",
    ]);
  });

  it("names an unchecked same-label record with its ledger payer suffix", () => {
    const facts = [{
      evidence: [{
        kind: "expense", label: "Harbor Lights Diner, paid by Lia (2026-12-04)",
        href: "/groups/7?expense=2770", recordId: 2770, groupId: 7, groupName: "Eaters",
      }],
    }];
    const markers = [
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2769", recordId: 2769, groupId: 7, groupName: "Eaters" },
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2770", recordId: 2770, groupId: 7, groupName: "Eaters" },
    ];
    const links = mergeMessageLinks(
      markers,
      facts,
      new Set(["expense:2769", "expense:2770"]),
      12,
      [],
      { "expense:2769": ", paid by Mia", "expense:2770": ", paid by Lia" }
    );
    expect(links.map((link) => link.label)).toEqual([
      "Harbor Lights Diner, paid by Mia (2026-12-04)",
      "Harbor Lights Diner, paid by Lia (2026-12-04)",
    ]);
  });

  it("uses a stable ordinal when the records have no checked payer and leaves a unique label unchanged", () => {
    const markers = [
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2721", recordId: 2721, groupId: 7, groupName: "Eaters" },
      { kind: "expense" as const, label: "Harbor Lights Diner (2026-12-04)", href: "/groups/7?expense=2722", recordId: 2722, groupId: 7, groupName: "Eaters" },
      { kind: "expense" as const, label: "Corner Cafe (2026-12-03)", href: "/groups/7?expense=2723", recordId: 2723, groupId: 7, groupName: "Eaters" },
    ];
    const links = mergeMessageLinks(markers, [], new Set(["expense:2721", "expense:2722", "expense:2723"]));
    expect(links.map((link) => link.label)).toEqual([
      "Harbor Lights Diner (1) (2026-12-04)",
      "Harbor Lights Diner (2) (2026-12-04)",
      "Corner Cafe (2026-12-03)",
    ]);
  });
});

function returned(...refs: RefInfo[]) {
  return new Map(refs.map((ref) => [ref.ref, ref]));
}

beforeEach(() => {
  db.sql.mockReset();
  db.transaction.mockReset();
  db.transaction.mockImplementation(async (run: unknown, _opts?: unknown) => {
    void _opts;
    const queries = typeof run === "function" ? run(db.sql) : run;
    return Promise.all(queries as Promise<unknown>[]);
  });
});

describe("answer markers", () => {
  it("turns only a returned and accessible marker into a link", () => {
    const expense = refInfo("expense", 5, "Dinner (2026-12-04)", 7);
    const person = refInfo("person", 2, "Ben", null);
    const rendered = renderAnswerMarkers(
      "Dinner [[expense:5]] was paid by Ben [[person:2]] and also [[expense:5]].",
      returned(expense, person),
      new Set(["expense:5", "person:2"])
    );
    expect(rendered.body).toBe("Dinner was paid by Ben and also.");
    expect(rendered.links).toEqual([
      { kind: "expense", label: "Dinner (2026-12-04)", href: "/groups/7?expense=5", recordId: 5, groupId: 7, groupName: null },
      { kind: "person", label: "Ben", href: "/people/2", recordId: 2, groupId: null, groupName: null },
    ]);
  });

  it("drops a forged or unreturned marker", () => {
    const rendered = renderAnswerMarkers(
      "A [[expense:999]] and B [[expense:5]].",
      returned(refInfo("expense", 5, "Dinner", 7)),
      new Set(["expense:5"])
    );
    expect(rendered.body).toBe("A and B (Dinner).");
    expect(rendered.links).toHaveLength(1);
  });

  it("does not link a returned ref that is no longer accessible", () => {
    const rendered = renderAnswerMarkers(
      "Owed [[expense:5]].",
      returned(refInfo("expense", 5, "Dinner", 7)),
      new Set()
    );
    expect(rendered.body).toBe("Owed.");
    expect(rendered.links).toEqual([]);
  });

  it("renders payment refs as payment links", () => {
    const rendered = renderAnswerMarkers(
      "Settled [[payment:8]].",
      returned(refInfo("payment", 8, "Repayment", 7)),
      new Set(["payment:8"])
    );
    expect(rendered.links).toEqual([
      { kind: "payment", label: "Repayment", href: "/groups/7?tab=balances&payment=8", recordId: 8, groupId: 7, groupName: null },
    ]);
  });

  it("keeps named records ahead of generic evidence links at the cap", () => {
    const named = [
      { kind: "expense" as const, label: "Internet", href: "/groups/8?expense=1", recordId: 1, groupId: 8, groupName: "Home" },
      { kind: "expense" as const, label: "Cleaning", href: "/groups/8?expense=2", recordId: 2, groupId: 8, groupName: "Home" },
    ];
    const facts = Array.from({ length: 12 }, (_, index) => ({
      evidence: [{
        kind: "group",
        label: `Group ${index + 1}`,
        href: `/groups/${index + 1}?tab=balances`,
        recordId: index + 1,
        groupId: index + 1,
        groupName: `Group ${index + 1}`,
      }],
    }));
    const accessible = new Set(Array.from({ length: 12 }, (_, index) => `group:${index + 1}`));
    const links = mergeMessageLinks([], facts, accessible, 12, named);
    expect(links).toHaveLength(12);
    expect(links.slice(0, 2).map((link) => link.label)).toEqual(["Internet", "Cleaning"]);
  });

  it("keeps single and double line breaks and bullets while collapsing only spaces and tabs", () => {
    const rendered = renderAnswerMarkers(
      "You are owed:\n- Cat $33.83  \n- Eve $32.60\n\n\nTotal $66.43 .\n\nThanks",
      returned(),
      new Set()
    );
    expect(rendered.body).toBe(
      "You are owed:\n- Cat $33.83\n- Eve $32.60\n\nTotal $66.43.\n\nThanks"
    );
    expect(rendered.body).not.toContain("\n\n\n");
    expect(rendered.body).not.toContain("$66.43 .");
    expect(renderAnswerMarkers("A\n \n\t\nB", returned(), new Set()).body).toBe("A\n\nB");
  });

  it("restores each record title when markers in a colon list are replaced", () => {
    const rendered = renderAnswerMarkers(
      "In Eaters, Ben paid $75.00 USD in total, across 2 expenses: [[expense:5803]] and [[expense:5806]].",
      returned(
        refInfo("expense", 5803, "Same amount (Nov 20)", 7),
        refInfo("expense", 5806, "Ferry (Nov 20)", 7)
      ),
      new Set(["expense:5803", "expense:5806"])
    );
    expect(rendered.body).toBe(
      "In Eaters, Ben paid $75.00 USD in total, across 2 expenses: Same amount and Ferry."
    );
  });

  it("drops a marker whose title is already written before it", () => {
    const rendered = renderAnswerMarkers(
      "Ferry [[expense:5806]] cost $45.00",
      returned(refInfo("expense", 5806, "Ferry (Nov 20)", 7)),
      new Set(["expense:5806"])
    );
    expect(rendered.body).toBe("Ferry cost $45.00");
  });

  it("leaves no text where an inaccessible marker was removed", () => {
    const rendered = renderAnswerMarkers(
      "Across 2 expenses: [[expense:5803]] and [[expense:5806]].",
      returned(
        refInfo("expense", 5803, "Same amount (Nov 20)", 7),
        refInfo("expense", 5806, "Ferry (Nov 20)", 7)
      ),
      new Set(["expense:5803"])
    );
    expect(rendered.body).toBe("Across 2 expenses: Same amount and.");
  });

  it("removes a space left before a colon without changing times", () => {
    const rendered = renderAnswerMarkers(
      "Dan [[person:4]]: $70.00 at 10:30",
      returned(refInfo("person", 4, "Dan", null)),
      new Set(["person:4"])
    );
    expect(rendered.body).toBe("Dan: $70.00 at 10:30");
  });
});

describe("ref parsing", () => {
  it("accepts the stable ref grammar only", () => {
    expect(parseRef("expense:123")).toEqual({ kind: "expense", id: 123 });
    expect(parseRef("person:4")).toEqual({ kind: "person", id: 4 });
    expect(parseRef("expense:-1")).toBeNull();
    expect(parseRef("bogus:1")).toBeNull();
  });

  it("parses every stored link form in any group", () => {
    expect(storedLinkRef({ kind: "expense", href: "/groups/9?expense=5", recordId: 5 }))
      .toEqual({ kind: "expense", id: 5, groupId: 9 });
    expect(storedLinkRef({ kind: "repayment", href: "/groups/9?tab=balances&payment=8", recordId: 8 }))
      .toEqual({ kind: "payment", id: 8, groupId: 9 });
    expect(storedLinkRef({ kind: "adjustment", href: "/groups/9?tab=balances&adjustment=6", recordId: 6 }))
      .toEqual({ kind: "adjustment", id: 6, groupId: 9 });
    expect(storedLinkRef({ kind: "balances", href: "/groups/9?tab=balances", recordId: null }))
      .toEqual({ kind: "balances", id: 9, groupId: 9 });
    expect(storedLinkRef({ kind: "person", href: "/people/2", recordId: 2 }))
      .toEqual({ kind: "person", id: 2, groupId: null });
    expect(storedLinkRef({ kind: "adjustment", href: "/groups/9?tab=balances", recordId: null })).toBeNull();
    expect(storedLinkRef({ kind: "expense", href: "/elsewhere/5", recordId: 5 })).toBeNull();
  });

  it("extracts refs from a tool payload", () => {
    expect(collectRefs({ refs: [{ ref: "expense:5", label: "Dinner", groupId: 7 }] })).toEqual([
      { ref: "expense:5", kind: "expense", label: "Dinner", href: "/groups/7?expense=5", recordId: 5, groupId: 7 },
    ]);
    expect(collectRefs(null)).toEqual([]);
  });
});

describe("source refs", () => {
  it("parses only explicit, well-formed dependency lists", () => {
    expect(parseSourceRefList([
      { ref: "group:7", groupId: 7 },
      { ref: "payment:8", groupId: null },
      { ref: "person:9", groupId: null },
    ])).toEqual([
      { ref: "group:7", groupId: 7 },
      { ref: "payment:8", groupId: null },
      { ref: "person:9", groupId: null },
    ]);
    expect(parseSourceRefList([{ ref: "expense:5", groupId: null }])).toBeNull();
    expect(parseSourceRefList([{ ref: "group:7", groupId: 8 }])).toBeNull();
    expect(parseSourceRefList("nope")).toBeNull();
  });

  it("scans nested group ids and refs without relying on displayed citations", () => {
    expect(scanSourceRefs({
      groupNets: [{ groupId: 9, netCents: 1167 }],
      refs: [{ ref: "group:7", groupId: 7 }],
      person: { ref: "person:2", groupId: null },
    })).toEqual(expect.arrayContaining([
      { ref: "group:9", groupId: 9 },
      { ref: "group:7", groupId: 7 },
      { ref: "person:2", groupId: null },
    ]));
  });

  it("inherits the nearest group id into nested record refs", () => {
    expect(scanSourceRefs({
      groups: [{
        groupId: 7,
        expenseRefs: [{ ref: "expense:3", id: 3 }],
        viewerLedger: { expenseRefs: [{ ref: "expense:3" }] },
      }],
    })).toEqual(expect.arrayContaining([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:3", groupId: 7 },
    ]));
  });

  it("does not treat free-text values as record refs", () => {
    expect(scanSourceRefs({ results: [{ groupId: 7, notes: "group:999", title: "expense:4" }] }))
      .toEqual([{ ref: "group:7", groupId: 7 }]);
  });

  it("converts legacy evidence links into source refs and fails closed on bad links", () => {
    expect(sourceRefsFromEvidenceLinks([
      { kind: "expense", label: "Home rent", href: "/groups/9?expense=5", recordId: 5 },
      { kind: "balances", label: "Home", href: "/groups/9?tab=balances", recordId: null },
    ])).toEqual([
      { ref: "expense:5", groupId: 9 },
      { ref: "group:9", groupId: 9 },
    ]);
    expect(sourceRefsFromEvidenceLinks([
      { kind: "adjustment", label: "Bad", href: "/groups/9?tab=balances", recordId: null },
    ])).toBeNull();
  });

  it("requires every source ref to pass the shared access check", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    await expect(sourceRefsAccessible([
      { ref: "group:7", groupId: 7 },
      { ref: "expense:5", groupId: 7 },
    ], 1)).resolves.toBe(true);
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "7" }]);
    await expect(sourceRefsAccessible([
      { ref: "group:8", groupId: 8 },
      { ref: "expense:5", groupId: 7 },
    ], 1)).resolves.toBe(false);
  });
});

describe("access checks", () => {
  it("checks the viewer's current membership in the same query", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(true);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("group_members gm");
    expect(db.sql.mock.calls[0].slice(1)).toContain(1);
  });

  it("does not include a record the access query drops", async () => {
    db.sql.mockResolvedValueOnce([]);
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(false);
  });

  it("does not link an expense under a group it does not belong to", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 9)], 1);
    expect(accessible.has("expense:5")).toBe(false);
  });

  it("checks people for a shared group or friendship", async () => {
    db.sql.mockResolvedValueOnce([{ id: "2" }]);
    const accessible = await accessibleRefs([refInfo("person", 2, "Ben", null)], 1);
    expect(accessible.has("person:2")).toBe(true);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("friendships");
    expect(statement).toContain("group_members");
  });
});

describe("batch access checks", () => {
  it("skips the access query when every ref is a known member group", async () => {
    const allowed = await sourceRefsBatchAccessible(
      [[{ ref: "group:7", groupId: 7 }], [{ ref: "person:2", groupId: null }]],
      1,
      new Set([7])
    );
    expect(allowed).toEqual([true, true]);
    expect(db.sql).not.toHaveBeenCalled();
  });

  it("still checks unknown groups and non-group refs", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "8" }]);
    const allowed = await sourceRefsBatchAccessible(
      [[{ ref: "group:8", groupId: 8 }, { ref: "expense:5", groupId: 7 }], [{ ref: "group:9", groupId: 9 }]],
      1,
      new Set([7])
    );
    expect(allowed).toEqual([true, false]);
    expect(db.sql).toHaveBeenCalledTimes(2);
  });
});

describe("standalone payments", () => {
  it("parses a person-page payment href and ignores the person id as the payment id", () => {
    expect(storedLinkRef({ kind: "repayment", href: "/people/2?payment=8", recordId: 8 }))
      .toEqual({ kind: "payment", id: 8, groupId: null });
    expect(storedLinkRef({ kind: "person", href: "/people/2?payment=8", recordId: 2 }))
      .toEqual({ kind: "payment", id: 8, groupId: null });
  });

  it("renders a payment outside any group as a person-page link", () => {
    const payment = refInfo("payment", 8, "Payment to Ben (Nov 25)", null, 2);
    expect(payment.href).toBe("/people/2?payment=8");
    const rendered = renderAnswerMarkers(
      "Settled [[payment:8]].",
      returned(payment),
      new Set(["payment:8"])
    );
    expect(rendered.links).toEqual([
      { kind: "payment", label: "Payment to Ben (Nov 25)", href: "/people/2?payment=8", recordId: 8, groupId: null, groupName: null },
    ]);
  });
});

describe("deleted and moved records", () => {
  function mockExpenseAccess(rows: { found: unknown[]; existing: unknown[]; members: unknown[] }) {
    db.sql.mockImplementation((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("SELECT e.id, e.group_id FROM expenses e")) return Promise.resolve(rows.found);
      if (text.includes("SELECT id, group_id FROM expenses WHERE id = ANY")) return Promise.resolve(rows.existing);
      if (text.includes("SELECT group_id FROM group_members")) return Promise.resolve(rows.members);
      return Promise.resolve([]);
    });
  }

  function statements(): string[] {
    return db.sql.mock.calls.map((call) => (call[0] as TemplateStringsArray).join("?"));
  }

  it("keeps a deleted expense accessible while the viewer still belongs to its stored group", async () => {
    mockExpenseAccess({ found: [], existing: [], members: [{ group_id: "7" }] });
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(true);
    expect(statements()[0]).toContain("SELECT e.id, e.group_id FROM expenses e");
    expect(statements()[1]).toContain("SELECT id, group_id FROM expenses WHERE id = ANY");
    expect(statements()[2]).toContain("SELECT group_id FROM group_members");
    expect(db.sql.mock.calls[2].slice(1).flat(Infinity)).toContain(7);
  });

  it("hides an expense that moved to a group the viewer cannot read", async () => {
    mockExpenseAccess({ found: [], existing: [{ id: "5", group_id: "9" }], members: [{ group_id: "7" }] });
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(false);
    const membership = db.sql.mock.calls.find((call) => (call[0] as TemplateStringsArray).join("?").includes("SELECT group_id FROM group_members"));
    expect(membership?.slice(1).flat(Infinity)).toContain(7);
    expect(membership?.slice(1).flat(Infinity)).not.toContain(9);
  });

  it("keeps an expense that moved to another group the viewer can also read", async () => {
    mockExpenseAccess({
      found: [{ id: "5", group_id: "9" }],
      existing: [{ id: "5", group_id: "9" }],
      members: [{ group_id: "7" }],
    });
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(true);
  });

  it("withholds a deleted expense once the viewer leaves its stored group", async () => {
    mockExpenseAccess({ found: [], existing: [], members: [] });
    const accessible = await accessibleRefs([refInfo("expense", 5, "Dinner", 7)], 1);
    expect(accessible.has("expense:5")).toBe(false);
    const membership = db.sql.mock.calls.find((call) => (call[0] as TemplateStringsArray).join("?").includes("SELECT group_id FROM group_members"));
    expect(membership?.slice(1).flat(Infinity)).toContain(7);
  });

  it("withholds a deleted comment's evidence", async () => {
    db.sql.mockResolvedValueOnce([]);
    const accessible = await accessibleRefs([refInfo("comment", 10, "Comment", 7)], 1);
    expect(accessible.has("comment:10")).toBe(false);
    const statement = (db.sql.mock.calls[0][0] as TemplateStringsArray).join("?");
    expect(statement).toContain("JOIN expenses e");
    expect(statement).toContain("group_members gm");
  });
});

describe("stored source refs", () => {
  it("resolves null-group expense and adjustment refs only when the viewer can read them", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7", group_name: "Eaters" }]);
    db.sql.mockResolvedValueOnce([{ id: "6", group_id: "8", group_name: "Home" }]);
    const resolved = await resolveStoredSourceRefs([
      { ref: "expense:5", groupId: null },
      { ref: "adjustment:6", groupId: null },
      { ref: "person:2", groupId: null },
    ], 1, async () => true);
    expect(resolved).toEqual([
      { ref: "expense:5", groupId: 7, groupName: "Eaters" },
      { ref: "adjustment:6", groupId: 8, groupName: "Home" },
      { ref: "person:2", groupId: null },
    ]);
  });

  it("returns null when a null-group expense cannot be read", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(resolveStoredSourceRefs([{ ref: "expense:5", groupId: null }], 1, async () => true)).resolves.toBeNull();
  });
});

describe("readable surfaces", () => {
  it("parses and links every new record kind", () => {
    expect(parseRef("message:9")).toEqual({ kind: "message", id: 9 });
    expect(parseRef("comment:10")).toEqual({ kind: "comment", id: 10 });
    expect(parseRef("receipt:11")).toEqual({ kind: "receipt", id: 11 });
    expect(parseRef("recurring:12")).toEqual({ kind: "recurring", id: 12 });
    expect(parseRef("unit:13")).toEqual({ kind: "unit", id: 13 });
    expect(parseRef("activity:14")).toEqual({ kind: "activity", id: 14 });
    expect(parseRef("notification:15")).toEqual({ kind: "notification", id: 15 });
    expect(storedLinkRef({ kind: "message", href: "/groups/7?tab=chat&message=9", recordId: 9 }))
      .toEqual({ kind: "message", id: 9, groupId: 7 });
    expect(storedLinkRef({ kind: "message", href: "/chat/2?message=9", recordId: 9 }))
      .toEqual({ kind: "message", id: 9, groupId: null });
    expect(storedLinkRef({ kind: "comment", href: "/groups/7?expense=5&comment=10", recordId: 10 }))
      .toEqual({ kind: "comment", id: 10, groupId: 7 });
    expect(storedLinkRef({ kind: "receipt", href: "/groups/7?expense=5&receipt=11", recordId: 11 }))
      .toEqual({ kind: "receipt", id: 11, groupId: 7 });
    expect(storedLinkRef({ kind: "recurring", href: "/groups/7?recurring=12", recordId: 12 }))
      .toEqual({ kind: "recurring", id: 12, groupId: 7 });
    expect(storedLinkRef({ kind: "unit", href: "/groups/7?tab=balances&unit=13", recordId: 13 }))
      .toEqual({ kind: "unit", id: 13, groupId: 7 });
    expect(storedLinkRef({ kind: "activity", href: "/activity", recordId: 14 }))
      .toEqual({ kind: "activity", id: 14, groupId: null });
    expect(storedLinkRef({ kind: "notification", href: "/notifications/15", recordId: 15 }))
      .toEqual({ kind: "notification", id: 15, groupId: null });
  });

  it("carries comment and receipt refs through the expense href", () => {
    expect(refInfo("comment", 10, "Comment", 7, undefined, "Eaters", { expenseId: 5 }).href)
      .toBe("/groups/7?expense=5&comment=10");
    expect(refInfo("receipt", 11, "Receipt", 7, undefined, "Eaters", { expenseId: 5 }).href)
      .toBe("/groups/7?expense=5&receipt=11");
    expect(refInfo("message", 9, "Message", 7).href).toBe("/groups/7?tab=chat&message=9");
    expect(refInfo("message", 9, "Message", null, undefined, null, { friendId: 2 }).href)
      .toBe("/chat/2?message=9");
  });

  it("requires membership for a comment and participant plus friendship for a message", async () => {
    db.sql.mockResolvedValueOnce([{ id: "10", group_id: "7" }]);
    const commentAccess = await accessibleRefs([refInfo("comment", 10, "Comment", 7)], 1);
    expect(commentAccess.has("comment:10")).toBe(true);
    expect((db.sql.mock.calls[0][0] as TemplateStringsArray).join("?")).toContain("group_members gm");
    db.sql.mockResolvedValueOnce([{ id: "9", channel: "dm", group_id: null }]);
    const dmAccess = await accessibleRefs([refInfo("message", 9, "Message", null)], 1);
    expect(dmAccess.has("message:9")).toBe(true);
    const dmStatement = (db.sql.mock.calls[1][0] as TemplateStringsArray).join("?");
    expect(dmStatement).toContain("FROM friendships f");
    expect(dmStatement).toContain("m.dm_a = ");
  });

  it("hides a stored answer that depends on a message or comment once access is lost", async () => {
    db.sql.mockResolvedValueOnce([]);
    await expect(sourceRefsAccessible([
      { ref: "message:9", groupId: 7 },
      { ref: "comment:10", groupId: 7 },
    ], 1)).resolves.toBe(false);
    db.sql.mockResolvedValueOnce([{ id: "10", group_id: "7" }]);
    db.sql.mockResolvedValueOnce([{ id: "9", channel: "group", group_id: "7" }]);
    await expect(sourceRefsAccessible([
      { ref: "message:9", groupId: 7 },
      { ref: "comment:10", groupId: 7 },
    ], 1)).resolves.toBe(true);
  });

  it("resolves a stored null-group comment or message from the app's own tables", async () => {
    db.sql.mockResolvedValueOnce([{ id: "10", group_id: "7", group_name: "Eaters" }]);
    db.sql.mockResolvedValueOnce([{ id: "9", group_id: "7", group_name: "Eaters" }]);
    const resolved = await resolveStoredSourceRefs([
      { ref: "comment:10", groupId: null },
      { ref: "message:9", groupId: null },
    ], 1, async () => true);
    expect(resolved).toEqual([
      { ref: "comment:10", groupId: 7, groupName: "Eaters" },
      { ref: "message:9", groupId: 7, groupName: "Eaters" },
    ]);
  });

  it("fails closed when a ref with a stored group is not accessible at persistence", async () => {
    db.sql.mockResolvedValueOnce([{ id: "5", group_id: "7", group_name: "Eaters" }]);
    await expect(resolveStoredSourceRefs([
      { ref: "expense:5", groupId: 7, groupName: "Eaters" },
    ], 1, async () => false)).resolves.toBeNull();
  });

  it("does not accept a comment or receipt source ref without a group", () => {
    expect(parseSourceRefList([{ ref: "comment:10", groupId: null }])).toBeNull();
    expect(parseSourceRefList([{ ref: "receipt:11", groupId: null }])).toBeNull();
    expect(parseSourceRefList([{ ref: "message:9", groupId: null }])).toEqual([{ ref: "message:9", groupId: null }]);
  });
});

describe("friend request refs", () => {
  it("maps the contract href and only admits the two parties", async () => {
    const info = refInfo("friend_request", 31, "Friend request from Ben", null);
    expect(info.href).toBe("/balances?friendRequest=31");
    expect(storedLinkRef({ kind: "friend_request", href: info.href, recordId: 31 }))
      .toEqual({ kind: "friend_request", id: 31, groupId: null });
    db.sql.mockResolvedValueOnce([{ id: "31" }]);
    expect((await accessibleRefs([info], 1)).has("friend_request:31")).toBe(true);
    db.sql.mockResolvedValueOnce([]);
    expect((await accessibleRefs([info], 9)).has("friend_request:31")).toBe(false);
  });
});

describe("marker titles in paragraphs and bullets", () => {
  it("renders a record title after a bullet marker unless the title is right before it", () => {
    const refs = new Map([
      ["expense:14078", refInfo("expense", 14078, "Harbor Lights Diner (2026-12-04)", 7)],
    ]);
    const accessible = new Set(["expense:14078"]);
    expect(renderAnswerMarkers("- [[expense:14078]], paid by Mia", refs, accessible).body)
      .toBe("- Harbor Lights Diner, paid by Mia");
    expect(renderAnswerMarkers("- Harbor Lights Diner, [[expense:14078]], paid by Mia", refs, accessible).body)
      .toBe("- Harbor Lights Diner,, paid by Mia");
    expect(renderAnswerMarkers("### [[expense:14078]]", refs, accessible).body)
      .toBe("### Harbor Lights Diner");
  });

  it("binds a subject id marker to that exact subject", () => {
    const subject = {
      id: "r5", recordKind: "expense", recordId: 5, title: "Dinner", href: "/groups/7?expense=5",
      group: { id: 7, name: "Eaters" },
    };
    const rendered = renderAnswerMarkers("Paid [[r5]]", new Map(), new Set(["expense:5"]), [subject]);
    expect(rendered.body).toBe("Paid (Dinner)");
    expect(rendered.links).toEqual([expect.objectContaining({ kind: "expense", recordId: 5 })]);
    expect(renderAnswerMarkers("Paid [[missing9]]", new Map(), new Set(["expense:5"]), [subject]).body).toBe("Paid");
  });

  it("renders line-start titles bare and mid-sentence titles in parentheses", () => {
    const refs = new Map([
      ["expense:14121", refInfo("expense", 14121, "Dock Diner (2026-12-06)", 7)],
      ["expense:14122", refInfo("expense", 14122, "Taxi (2026-12-06)", 7)],
    ]);
    const accessible = new Set(["expense:14121", "expense:14122"]);
    expect(renderAnswerMarkers("split Mia $15.46, Ben $15.46, Cat $15.45 [[expense:14121]];", refs, accessible).body)
      .toBe("split Mia $15.46, Ben $15.46, Cat $15.45 (Dock Diner);");
    expect(renderAnswerMarkers("1. Paid by Mia [[expense:14121]], split equally", refs, accessible).body)
      .toBe("1. Paid by Mia (Dock Diner), split equally");
    expect(renderAnswerMarkers("Taxi from the airport ($30.00 total) [[expense:14122]].", refs, accessible).body)
      .toBe("Taxi from the airport ($30.00 total).");
    expect(renderAnswerMarkers("- [[expense:14121]], paid by Mia", refs, accessible).body)
      .toBe("- Dock Diner, paid by Mia");
  });
});

describe("batched read-only ref access transactions", () => {
  it("batches multi-kind accessibleRefs checks into one read-only transaction and skips the viewer self-person ref", async () => {
    db.sql
      .mockResolvedValueOnce([{ id: "5", group_id: "7" }])
      .mockResolvedValueOnce([{ id: "8", group_id: "7" }])
      .mockResolvedValueOnce([{ id: "7" }])
      .mockResolvedValueOnce([{ id: "2" }])
      .mockResolvedValueOnce([{ id: "10", group_id: "7" }])
      .mockResolvedValueOnce([{ id: "9", channel: "group", group_id: "7" }]);
    const accessible = await accessibleRefs([
      refInfo("expense", 5, "Dinner", 7),
      refInfo("payment", 8, "Payment", 7),
      refInfo("group", 7, "Eaters", 7),
      refInfo("person", 1, "Mia", null),
      refInfo("person", 2, "Ben", null),
      refInfo("comment", 10, "Comment", 7),
      refInfo("message", 9, "Message", 7),
    ], 1);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.transaction.mock.calls[0][1]).toEqual({ readOnly: true });
    expect([...accessible].sort()).toEqual([
      "comment:10", "expense:5", "group:7", "message:9", "payment:8", "person:2",
    ]);
    expect(accessible.has("person:1")).toBe(false);
    const peopleCall = db.sql.mock.calls.find((call) =>
      (call[0] as TemplateStringsArray).join("?").includes("FROM users u")
    );
    expect(peopleCall?.slice(1).flat(Infinity)).toEqual([2, 1, 1, 1, 1]);
  });

  it("skips querying users when the only person ref is the viewer", async () => {
    const accessible = await accessibleRefs([refInfo("person", 1, "Mia", null)], 1);
    expect(accessible.size).toBe(0);
    expect(db.sql).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("batches multi-kind null-group resolution in resolveStoredSourceRefs into one read-only transaction", async () => {
    db.sql
      .mockResolvedValueOnce([{ id: "5", group_id: "7", group_name: "Eaters" }])
      .mockResolvedValueOnce([{ id: "6", group_id: "8", group_name: "Home" }])
      .mockResolvedValueOnce([{ id: "9", group_id: "7", group_name: "Eaters" }]);
    const resolved = await resolveStoredSourceRefs([
      { ref: "expense:5", groupId: null },
      { ref: "adjustment:6", groupId: null },
      { ref: "message:9", groupId: null },
    ], 1, async () => true);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.transaction.mock.calls[0][1]).toEqual({ readOnly: true });
    expect(resolved).toEqual([
      { ref: "expense:5", groupId: 7, groupName: "Eaters" },
      { ref: "adjustment:6", groupId: 8, groupName: "Home" },
      { ref: "message:9", groupId: 7, groupName: "Eaters" },
    ]);
  });
});
