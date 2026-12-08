import { describe, expect, it } from "vitest";
import {
  filterSubjectsForAccess,
  recordSubject,
  answerSubjectSelection,
  composeFactAnswer,
  nonMoneyText,
  selectBreakdown,
  subjectFactText,
  balanceSubject,
  aggregateSubject,
  renderFactAspect,
  type RecordSubject,
} from "../ai-evidence";

function contribution(overrides: Record<string, unknown> = {}) {
  return {
    kind: "expense",
    recordId: 9,
    title: "Lunch",
    href: "/groups/7?expense=9",
    amountCents: 3500,
    currency: "USD",
    date: "2026-12-03",
    payerId: 2,
    viewerId: 1,
    counterpartyId: 2,
    viewerShareCents: 1200,
    counterpartyShareCents: 2300,
    effectCents: 1200,
    ...overrides,
  };
}

function harbor(id: number, payerId: number, payerName: string, amountCents = 4637): RecordSubject {
  return recordSubject({
    recordKind: "expense",
    recordId: id,
    title: "Harbor Lights Diner",
    date: "2026-12-04",
    group: { id: 7, name: "Eaters" },
    currency: "USD",
    amountCents,
    payer: { id: payerId, name: payerName },
    shares: [
      { person: { id: 1, name: "Mia" }, cents: 1546 },
      { person: { id: 2, name: "Ben" }, cents: 1546 },
      { person: { id: 3, name: "Cat" }, cents: 1545 },
    ],
    href: `/groups/7?expense=${id}`,
    receiptHref: null,
  });
}

describe("ledger breakdown selection", () => {
  it("shows both same-title records for any wording and never certifies the prose", () => {
    const subjects = [harbor(14093, 1, "Mia"), harbor(14094, 4, "Lia")];
    for (const answer of [
      "Both Harbor Lights Diner charges are $46.37.",
      "Harbor Lights Diner\n- $46.37, paid by Mia\n- $46.37, paid by Lia",
      "Harbor Lights Diner $46.37 each.",
    ]) {
      const selection = selectBreakdown(subjects, answer);
      expect(selection.subjects).toHaveLength(2);
      for (const subject of selection.subjects) {
        expect(subject.kind).toBe("record");
        if (subject.kind !== "record") continue;
        expect(subject.amountCents).toBe(4637);
        expect(subject.shares).toHaveLength(3);
        expect(subject.href).toBe(`/groups/7?expense=${subject.recordId}`);
        expect(subject.payer).not.toBeNull();
      }
    }
  });

  it("includes a record by exact title or amount and keeps all of its parts", () => {
    const dinner = recordSubject({
      recordKind: "expense",
      recordId: 5,
      title: "Dinner",
      date: "2026-12-04",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 5000,
      payer: { id: 1, name: "Mia" },
      shares: [
        { person: { id: 1, name: "Mia" }, cents: 2000 },
        { person: { id: 2, name: "Ben" }, cents: 3000 },
      ],
      href: "/groups/7?expense=5",
      receiptHref: null,
    });
    const selection = selectBreakdown([dinner], "Dinner was $50.00.");
    expect(selection.subjects).toEqual([expect.objectContaining({
      kind: "record",
      title: "Dinner",
      amountCents: 5000,
      payer: expect.objectContaining({ id: 1, name: "Mia" }),
      shares: [
        expect.objectContaining({ cents: 2000, person: expect.objectContaining({ id: 1 }) }),
        expect.objectContaining({ cents: 3000, person: expect.objectContaining({ id: 2 }) }),
      ],
    })]);
  });

  it("shows the exact amount a Mia-paid Lunch sentence names without treating it as paid by Ben", () => {
    const lunch = recordSubject({
      recordKind: "expense",
      recordId: 6,
      title: "Lunch",
      date: "2026-12-03",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 5000,
      payer: { id: 1, name: "Mia" },
      shares: [{ person: { id: 2, name: "Ben" }, cents: 5000 }],
      href: "/groups/7?expense=6",
      receiptHref: null,
    });
    const selection = selectBreakdown([lunch], "Ben paid $50.00 for Lunch.");
    expect(selection.subjects).toHaveLength(1);
    const subject = selection.subjects[0];
    expect(subject.kind === "record" && subject.payer?.name).toBe("Mia");
  });

  it("drops a computed total that matches no typed fact", () => {
    const dinner = recordSubject({
      recordKind: "expense",
      recordId: 5,
      title: "Dinner",
      date: "2026-12-04",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 5000,
      payer: { id: 1, name: "Mia" },
      shares: [{ person: { id: 1, name: "Mia" }, cents: 2000 }],
      href: "/groups/7?expense=5",
      receiptHref: null,
    });
    const composed = composeFactAnswer("Dinner was $50.00, so your total is $19.50.", [dinner]);
    expect(composed.body).toContain("Dinner, $50.00, paid by Mia");
    expect(composed.body).not.toContain("$19.50");
  });

  it("does not pad a large read with unrelated records", () => {
    const subjects = Array.from({ length: 12 }, (_, index) => recordSubject({
      recordKind: "expense",
      recordId: 100 + index,
      title: `Record ${index + 1}`,
      date: "2026-12-04",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      amountCents: 1000 + index,
      payer: { id: 1, name: "Mia" },
      shares: [],
      href: `/groups/7?expense=${100 + index}`,
      receiptHref: null,
    }));
    const selection = selectBreakdown(subjects, "Record 3 and Record 9 were the ones.");
    expect(selection.subjects).toHaveLength(2);
    expect(selection.subjects.map((subject) => subject.kind === "record" ? subject.title : "")).toEqual(["Record 3", "Record 9"]);
    expect(selection.hiddenCount).toBe(10);
  });
});

describe("ledger subject access", () => {
  it("drops a record subject the viewer can no longer read", () => {
    const subjects = [harbor(14093, 1, "Mia"), harbor(14094, 4, "Lia")];
    const visible = filterSubjectsForAccess(subjects, new Set(["expense:14093"]));
    expect(visible.map((subject) => subject.kind === "record" && subject.recordId)).toEqual([14093]);
  });

  it("keeps an inaccessible person as a plain name", () => {
    const subjects = filterSubjectsForAccess([{
      kind: "balance",
      id: "b1",
      person: { id: 1014, name: "Ben" },
      scope: "outside_groups",
      group: null,
      currency: "USD",
      direction: "owes_you",
      amountCents: 500,
      contributing: [{ kind: "payment", recordId: 566, title: "Payment from Ben", href: "/people/1014?payment=566", amountCents: 500, currency: "USD" }],
      groupBalancesHref: null,
    }], new Set(["payment:566"]));
    expect(subjects[0]).toMatchObject({ kind: "balance", person: { name: "Ben", linkable: false } });
  });

  it("filters aggregate records and its group by current access", () => {
    const [subject] = filterSubjectsForAccess([{
      kind: "aggregate",
      id: "a1",
      measure: "total_spend",
      payer: null,
      scope: "group",
      group: { id: 9, name: "Home" },
      currency: "USD",
      amountCents: 9000,
      count: 2,
      records: [
        { kind: "expense", recordId: 5, title: "Rent", href: "/groups/9?expense=5", amountCents: 5000, currency: "USD" },
        { kind: "expense", recordId: 6, title: "Power", href: "/groups/9?expense=6", amountCents: 4000, currency: "USD" },
      ],
    }], new Set(["expense:5"]));
    expect(subject).toBeUndefined();
  });

  it("drops a balance group and its balances link when the group is gone", () => {
    const [subject] = filterSubjectsForAccess([{
      kind: "balance",
      id: "b9",
      person: { id: 2, name: "Ben" },
      scope: "group",
      group: { id: 9, name: "Home" },
      currency: "USD",
      direction: "owes_you",
      amountCents: 500,
      contributing: [],
      groupBalancesHref: "/groups/9?tab=balances",
    }], new Set(["person:2"]));
    expect(subject).toBeUndefined();
  });

  it("does not show a money-only answer even when nothing was read", () => {
    const composed = composeFactAnswer("The total is $12.00.", []);
    expect(composed.body).toBe("The amount was not shown because it was not read from the ledger.");
  });

  it("keeps readable receipt prices when the turn read no ledger records", () => {
    const composed = composeFactAnswer(
      "Harbor Lights Diner\nDate: Dec 4\nLine items:\n- Tacos $12.00\n- Coffee $3.50\nSubtotal $15.50\nTax $1.24\nTotal $16.74 [[person:2]]",
      [],
      "Read this receipt",
      [],
      1,
      true
    );
    expect(composed.body).toContain("Tacos $12.00");
    expect(composed.body).toContain("Coffee $3.50");
    expect(composed.body).toContain("Total $16.74");
    expect(composed.body).not.toContain("[[person:2]]");
    expect(composed.body).not.toContain("The amount was not shown because it was not read from the ledger.");
    expect(composed.removedMoney).toBe(false);
  });

  it("strips an unverified ledger claim from a printed receipt reply", () => {
    const composed = composeFactAnswer(
      "Harbor Lights Diner\n- Tacos $12.00\n- Coffee $3.50\nTotal $16.74\nYou owe Bob $50.00.",
      [],
      "Read this receipt",
      [],
      1,
      true
    );
    expect(composed.body).toContain("Tacos $12.00");
    expect(composed.body).toContain("Coffee $3.50");
    expect(composed.body).toContain("Total $16.74");
    expect(composed.body).not.toContain("You owe Bob $50.00");
    expect(composed.body).toContain("The amount was not shown because it was not read from the ledger.");
  });

  it("keeps printed receipt lines beside verified ledger facts and blocks ledger claims", () => {
    const lunch = recordSubject({
      recordKind: "expense", recordId: 9, title: "Lunch", date: "2026-12-03",
      group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    });
    const composed = composeFactAnswer(
      "Receipt:\n- Tacos $12.00\nTotal $16.74\nYou owe Bob $50.00.",
      [lunch],
      "Read this receipt and what do I owe Bob?",
      [],
      1,
      true
    );
    expect(composed.body).toContain("Lunch, $35.00, paid by Bob");
    expect(composed.body).toContain("Tacos $12.00");
    expect(composed.body).toContain("Total $16.74");
    expect(composed.body).not.toContain("You owe Bob $50.00");
    expect(composed.explanation).toContain("Tacos $12.00");
    expect(composed.explanation).not.toContain("Lunch, $35.00");
  });
});

describe("figures tied to structured subjects", () => {
  it("does not show a direction-reversed balance from a matching amount", () => {
    const balance = balanceSubject({
      person: { id: 2, name: "Bob" },
      scope: "group",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      direction: "you_owe",
      amountCents: 3500,
    });
    const composed = composeFactAnswer("Bob owes you $35.00.", [balance]);
    expect(composed.body).not.toContain("Bob owes you $35.00");
    expect(composed.body).toContain("You owe Bob $35.00 in Eaters");
    expect(subjectFactText(balance)).toBe("You owe Bob $35.00 in Eaters");
  });

  it("does not treat an unrelated record share as proof of a total", () => {
    const record = harbor(14093, 1, "Mia", 5000);
    const composed = composeFactAnswer("Bob owes you $15.46.", [record]);
    expect(composed.body).not.toContain("Bob owes you $15.46");
    expect(composed.body).toContain("Harbor Lights Diner, $50.00, paid by Mia");
  });

  it("keeps hypothetical figures separate from current facts", () => {
    const current = balanceSubject({
      person: { id: 2, name: "Ben" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "you_owe", amountCents: 2249,
    });
    const hypothetical = balanceSubject({
      person: { id: 2, name: "Ben" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "you_owe", amountCents: 1749, hypothetical: true,
    });
    const selection = answerSubjectSelection([current, hypothetical], `What-if [[${hypothetical.id}]]`);
    expect(selection.subjects).toEqual([hypothetical]);
    const composed = composeFactAnswer(`What-if [[${hypothetical.id}]]`, selection.subjects);
    expect(composed.body).toContain("What-if");
    expect(composed.body).toContain("you would owe Ben $17.49");
    expect(composed.body).not.toContain("You owe Ben $22.49");
  });
});

describe("breakdown caps and hidden counts", () => {
  it("keeps a hidden count when more than five subjects match nothing", () => {
    const subjects = Array.from({ length: 6 }, (_, index) => recordSubject({
      recordKind: "expense", recordId: 100 + index, title: `Note ${index}`, date: "2026-12-01",
      group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 100 + index,
      payer: { id: 1, name: "Mia" }, shares: [], href: `/groups/7?expense=${100 + index}`, receiptHref: null,
    }));
    expect(selectBreakdown(subjects, "Nothing here matches.")).toEqual({ subjects: [], hiddenCount: 6 });
  });

  it("caps stored records but keeps every ref for Sources", () => {
    const records = Array.from({ length: 15 }, (_, index) => ({
      kind: "expense", recordId: index + 1, title: `Note ${index}`, href: `/groups/7?expense=${index + 1}`,
      amountCents: 100, currency: "USD",
    }));
    const subject = aggregateSubject({
      measure: "total_spend", payer: null, scope: "all", group: null,
      currency: "USD", amountCents: 1500, count: 15, records,
    });
    expect(subject.records).toHaveLength(10);
    expect(subject.recordRefs).toHaveLength(15);
    expect(subject.recordsHidden).toBe(5);
  });
});

describe("reloaded totals and balances", () => {
  it("filters aggregate records and balance groups by current access", () => {
    const aggregate = aggregateSubject({
      measure: "total_spend", payer: null, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", amountCents: 500, count: 2,
      records: [
        { kind: "expense", recordId: 1, title: "One", href: "/groups/7?expense=1", amountCents: 200, currency: "USD" },
        { kind: "expense", recordId: 2, title: "Two", href: "/groups/7?expense=2", amountCents: 300, currency: "USD" },
      ],
    });
    const balance = balanceSubject({
      person: { id: 2, name: "Ben" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "owes_you", amountCents: 500,
      contributing: [{ kind: "expense", recordId: 1, title: "One", href: "/groups/7?expense=1", amountCents: 500, currency: "USD" }],
    });
    const visible = filterSubjectsForAccess([aggregate, balance], new Set(["group:7", "expense:1"]));
    expect(visible).toEqual([expect.objectContaining({
      kind: "balance",
      group: { id: 7, name: "Eaters" },
      contributing: [expect.objectContaining({ recordId: 1 })],
    })]);
    const fullyVisible = filterSubjectsForAccess([aggregate], new Set(["group:7", "expense:1", "expense:2"]));
    expect(fullyVisible[0]).toMatchObject({ kind: "aggregate", recordRefs: ["expense:1", "expense:2"] });
  });
});

describe("server-written fact answers", () => {
  it("drops model money and writes the typed fact sentences", async () => {
    const lunch = recordSubject({
      recordKind: "expense", recordId: 9, title: "Lunch", date: "2026-12-04",
      group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
      payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=9", receiptHref: null,
    });
    const balance = balanceSubject({
      person: { id: 2, name: "Bob" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "you_owe", amountCents: 3500,
    });
    const composed = composeFactAnswer("Lunch cost $35.00. Bob owes you $35.00.", [lunch, balance]);
    expect(composed.body).not.toContain("Bob owes you $35.00");
    expect(composed.body).not.toContain("Lunch cost $35.00");
    expect(composed.body).toContain("You owe Bob $35.00 in Eaters");
    expect(composed.body).toContain("Lunch, $35.00, paid by Mia");
    expect(composed.body).not.toContain("Amounts are shown from your ledger.");
  });

  it("keeps nonmonetary explanation and marks money removal", () => {
    const safe = nonMoneyText("Here is what I found.\nLunch cost $35.00.\nThe receipt is attached.");
    expect(safe.text).toContain("Here is what I found.");
    expect(safe.text).toContain("The receipt is attached.");
    expect(safe.text).not.toContain("$35.00");
    expect(safe.removed).toBe(true);
  });

  it("uses only cited subjects and writes what-if facts conditionally", () => {
    const current = balanceSubject({
      person: { id: 2, name: "Bob" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "owes_you", amountCents: 1249,
    });
    const hypothetical = balanceSubject({
      person: { id: 2, name: "Bob" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "owes_you", amountCents: 1200, hypothetical: true,
    });
    const selection = answerSubjectSelection([current, hypothetical], `What if? [[${hypothetical.id}]]`);
    expect(selection.subjects).toEqual([hypothetical]);
    expect(composeFactAnswer(`What if? [[${hypothetical.id}]]`, selection.subjects).body)
      .toContain("What-if: Bob would owe you $12.00 in Eaters");
  });
});

describe("facts at marker positions", () => {
  const balance = (id: string, name: string, direction: "you_owe" | "owes_you", cents: number, group: { id: number; name: string } | null, hypothetical = false) => ({
    kind: "balance" as const, id, person: { id: 2, name }, scope: group ? "group" as const : "outside_groups" as const,
    group, currency: "USD", direction, amountCents: cents, contributing: [], groupBalancesHref: null,
    ...(hypothetical ? { hypothetical: true } : {}),
  });
  const lunch = recordSubject({
    recordKind: "expense", recordId: 11, title: "Lunch", date: "2026-12-04",
    group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
    payer: { id: 1, name: "Mia" }, shares: [], href: "/groups/7?expense=11", receiptHref: null,
  });

  it("lists cited facts separately without splicing the model's prose", () => {
    const b1 = balance("b1", "Bob", "you_owe", 3500, { id: 7, name: "Eaters" });
    const composed = composeFactAnswer("Here is where you stand. [[b1]] That comes from [[expense:11]].", [b1, lunch]);
    expect(composed.body).toContain("You owe Bob $35.00 in Eaters");
    expect(composed.body).toContain("Lunch, $35.00, paid by Mia");
    expect(composed.body).not.toContain("Here is where you stand.");
    expect(composed.explanation).toBe("");
  });

  it("never leaves a dangling frame around two cited facts", () => {
    const b2 = balance("b2", "Bob", "owes_you", 1200, null);
    const b3 = balance("b3", "Bob", "owes_you", 800, { id: 7, name: "Eaters" }, true);
    const composed = composeFactAnswer("[[b2]] and if you settle lunch, [[b3]]", [b2, b3]);
    expect(composed.body).toContain("Bob owes you $12.00 outside groups");
    expect(composed.body).toContain("What-if: Bob would owe you $8.00 in Eaters · not in your ledger");
    expect(composed.body).not.toContain("and if you settle lunch,");
  });

  it("says plainly when removed money has no fact behind it", () => {
    const composed = composeFactAnswer("You owe Bob $20.00.", []);
    expect(composed.body).toBe("The amount was not shown because it was not read from the ledger.");
    expect(composed.body).not.toContain("Amounts are shown from your ledger.");
  });

  it("lists an uncited selected fact after the prose", () => {
    const b1 = balance("b1", "Bob", "you_owe", 3500, { id: 7, name: "Eaters" });
    const composed = composeFactAnswer("Here is your answer.", [b1]);
    expect(composed.body).not.toContain("Here is your answer.");
    expect(composed.body).toBe("You owe Bob $35.00 in Eaters");
  });
});

describe("clarifying and natural fallback wording", () => {
  it("keeps a clarifying question for a bare user amount", () => {
    const composed = composeFactAnswer("Did you mean $20.00 for dinner?", [], "I paid 20 for dinner");
    expect(composed.body).toBe("Did you mean $20.00 for dinner?");
  });

  it("keeps a clarifying question for a user amount in CAD", () => {
    const composed = composeFactAnswer("Did you mean CA$20.00 for dinner?", [], "I paid 20 CAD for dinner");
    expect(composed.body).toBe("Did you mean CA$20.00 for dinner?");
  });

  it("drops a contradicted balance explanation in the fallback path", () => {
    const b1 = balanceSubject({
      person: { id: 2, name: "Bob" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "you_owe", amountCents: 3500,
    });
    const composed = composeFactAnswer("Bob owes you money for lunch. [[b1]]", [b1]);
    expect(composed.body).toContain("You owe Bob $35.00 in Eaters");
    expect(composed.body).not.toContain("Bob owes you");
  });

  it("does not duplicate a natural debt sentence around a marker", () => {
    const b1 = balanceSubject({
      person: { id: 2, name: "Ben" }, scope: "group", group: { id: 7, name: "Eaters" },
      currency: "USD", direction: "you_owe", amountCents: 3500,
    });
    const composed = composeFactAnswer("You owe Ben [[b1]] in Eaters", [b1]);
    expect(composed.body).toBe("You owe Ben $35.00 in Eaters");
    expect(composed.body.match(/You owe Ben/g)).toHaveLength(1);
  });
});

describe("reconciling balance explanations", () => {
  const bob = () => balanceSubject({
    person: { id: 2, name: "Bob" },
    scope: "group",
    group: { id: 7, name: "Eaters" },
    currency: "USD",
    direction: "you_owe",
    amountCents: 700,
    contributing: [
      contribution(),
      contribution({
        kind: "payment", recordId: 12, title: "Payment", date: "2026-12-04",
        amountCents: 500, payerId: 1, effectCents: -500,
      }),
      contribution({
        kind: "adjustment", recordId: 13, title: "Refund", date: null,
        amountCents: 300, payerId: null, effectCents: 300,
      }),
      contribution({
        kind: "payment", recordId: 14, title: "Payment", date: "2026-12-05",
        amountCents: 300, payerId: 2, effectCents: -300,
      }),
    ],
  });

  it("states who did what, signs each effect, and sums exactly to the balance", () => {
    const text = renderFactAspect(bob(), { subject: "b1", aspect: "reason" }, 1);
    expect(text).toContain("Lunch, Dec 3: Bob paid $35.00, your share $12.00, adds $12.00 to what you owe Bob.");
    expect(text).toContain("Payment, Dec 4: you paid Bob $5.00, reduces what you owe Bob by $5.00.");
    expect(text).toContain("Refund: adds $3.00 to what you owe Bob.");
    expect(text).toContain("Payment, Dec 5: Bob paid you $3.00, reduces what you owe Bob by $3.00.");
    expect(text).toContain("These records add up to the $7.00 you owe Bob.");
    expect(text).not.toContain("Lunch (2026-12-03) on Dec 3");
  });

  it("never lets a simplified, truncated or drifted list look complete", () => {
    const simplified = balanceSubject({
      person: { id: 2, name: "Bob" },
      scope: "group",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      direction: "you_owe",
      amountCents: 700,
      contributing: [contribution({ effectCents: 500 })],
      nettingDeltaCents: 200,
      driftCents: 25,
      recordsTotal: 4,
    });
    const text = renderFactAspect(simplified, { subject: "b1", aspect: "reason" }, 1);
    expect(text).toContain("simplified");
    expect(text).toContain("netting");
    expect(text).toContain("rounding drift");
    expect(text).toContain("remains unreconciled");
  });

  it("reports records left out beyond ten and keeps each currency separate", () => {
    const many = balanceSubject({
      person: { id: 2, name: "Bob" },
      scope: "group",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      direction: "you_owe",
      amountCents: 1200,
      contributing: Array.from({ length: 12 }, (_, index) =>
        contribution({ recordId: 100 + index, title: `Item ${index + 1}`, amountCents: 100, effectCents: 100 })
      ),
    });
    const text = renderFactAspect(many, { subject: "b1", aspect: "reason" }, 1);
    expect(text).toContain("showing 10 of 12 contributing records, 2 left out");

    const cad = balanceSubject({
      person: { id: 2, name: "Bob" },
      scope: "group",
      group: { id: 8, name: "Cabin" },
      currency: "CAD",
      direction: "you_owe",
      amountCents: 500,
      contributing: [contribution({ currency: "CAD", amountCents: 500, viewerShareCents: 500, counterpartyShareCents: 0, effectCents: 500 })],
    });
    expect(renderFactAspect(cad, { subject: "b2", aspect: "reason" }, 1)).toContain("CA$5.00 you owe Bob");
  });
});

describe("trustworthy fallback answers", () => {
  const lunch = () => recordSubject({
    recordKind: "expense", recordId: 9, title: "Lunch", date: "2026-12-03",
    group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 3500,
    payer: { id: 2, name: "Bob" }, shares: [{ person: { id: 1, name: "Alice" }, cents: 1200 }],
    href: "/groups/7?expense=9", receiptHref: null,
  });
  const debt = () => balanceSubject({
    person: { id: 2, name: "Bob" }, scope: "group", group: { id: 7, name: "Eaters" },
    currency: "USD", direction: "you_owe", amountCents: 700,
  });

  it("never shows contrary model commentary beside financial facts", () => {
    const composed = composeFactAnswer("Bob owes you money for lunch.", [debt()], "Who owes whom?", [], 1);
    expect(composed.body).toBe("You owe Bob $7.00 in Eaters");
    expect(composed.body).not.toContain("Bob owes you");
  });

  it("keeps an empty stored explanation free of the ledger label on reload", () => {
    const live = composeFactAnswer("", [lunch()], "", [], 1);
    const reload = composeFactAnswer("", [lunch()], "", [], 1);
    expect(live.body).toBe(reload.body);
    expect(live.body).not.toContain("Amounts are shown from your ledger.");
    expect(live.body).toBe("Lunch, $35.00, paid by Bob · Dec 3, Eaters; your share $12.00");
  });

  it("distinguishes same-title, same-amount duplicate records", () => {
    const first = recordSubject({
      recordKind: "expense", recordId: 14093, title: "Harbor Lights Diner", date: "2026-12-04",
      group: { id: 7, name: "Eaters" }, currency: "USD", amountCents: 4637,
      payer: { id: 2, name: "Bob" }, shares: [], href: "/groups/7?expense=14093", receiptHref: null,
    });
    const second = { ...first, id: "r14094", recordId: 14094 };
    const composed = composeFactAnswer("", [first, second], "", [], 1);
    expect(composed.body).toContain("(record 14093)");
    expect(composed.body).toContain("(record 14094)");
    expect(composed.body.split("\n")[0]).not.toBe(composed.body.split("\n")[1]);
  });
});

describe("refund wording and legacy effect data", () => {
  it("states a negative record as a refund with positive amounts", () => {
    const refund = balanceSubject({
      person: { id: 2, name: "Bob" },
      scope: "group",
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      direction: "you_owe",
      amountCents: 400,
      contributing: [contribution({
        recordId: 30,
        title: "Lunch refund",
        date: "2026-12-04",
        amountCents: -1000,
        viewerShareCents: -400,
        counterpartyShareCents: -600,
        effectCents: -400,
      })],
    });
    const text = renderFactAspect(refund, { subject: "b1", aspect: "reason" }, 1);
    expect(text).toContain("Lunch refund, Dec 4: refund of $10.00 to Bob, your part $4.00, reduces what you owe Bob by $4.00.");
    expect(text).not.toContain("-$10.00");
    expect(text).not.toContain("-$4.00");
  });

  it("calls older balances without effect data unavailable instead of zero", () => {
    const older = {
      kind: "balance" as const,
      id: "b1",
      person: { id: 2, name: "Bob" },
      scope: "group" as const,
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      direction: "you_owe" as const,
      amountCents: 3500,
      contributing: [{
        kind: "expense", recordId: 9, title: "Lunch", href: "/groups/7?expense=9",
        amountCents: 3500, currency: "USD", date: "2026-12-03",
      }],
      groupBalancesHref: "/groups/7?tab=balances",
    };
    const text = renderFactAspect(older, { subject: "b1", aspect: "reason" }, 1);
    expect(text).toContain("per-record effects were not saved");
    expect(text).not.toContain("$0.00");
    expect(text).not.toContain("remains unreconciled");
  });
});
