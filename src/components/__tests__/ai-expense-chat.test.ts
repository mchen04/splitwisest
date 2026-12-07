import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  AnswerBody,
  CheckedFacts,
  ProposalMessage,
  ProposalStatus,
  ReceiptLocationNote,
  RecordedExpenseCard,
  RecordLinks,
  SourceBrowser,
  SourceGroups,
  SourceItemLink,
  answerBlocks,
  dateText,
  displayAnswerBody,
  draftChanges,
  isErrorMessage,
  keepComposerFocusOnLinkPress,
  mergeSourcePage,
  messageAnchorId,
  messageSourcesPath,
  proposalSavedWithEdits,
  proposalStatusLabel,
  readableLabel,
  refocusComposerAfterLinkActivation,
  recordChipText,
  restoreSourceBrowserFocus,
  showAllSourcesText,
  sourceAmountText,
  sourceBreakdownText,
  sourceSectionText,
  sourceSummaryText,
  sourceToggleText,
  visibleSourceLinks,
  type AiProposal,
} from "../ai-expense-chat";
import { CHAT_ACTION_FOCUS } from "../ai-chat/focus";
import { Button } from "../ui";
import type { AiDraftInput } from "@/lib/ai-expense-draft";

const members = [
  { id: 1, displayName: "Ada", username: "ada" },
  { id: 2, displayName: "Ben", username: "ben" },
];

const categories = [
  { id: 3, name: "Food", icon: null },
  { id: 4, name: "Travel", icon: null },
];

function draft(overrides: Partial<AiDraftInput> = {}): AiDraftInput {
  return {
    title: "Dinner",
    amountCents: 1850,
    currency: "USD",
    date: "2026-11-20",
    payerId: 2,
    categoryId: 3,
    notes: "",
    splitMethod: "equal",
    participants: [{ userId: 1 }, { userId: 2 }],
    ...overrides,
  };
}

describe("answer rendering blocks", () => {
  it("renders dash-prefixed lines as one list and other lines as paragraphs", () => {
    expect(answerBlocks("You owe Ben $8.00.\n- Dinner on 2026-11-20\n- Taxi\n\nAsk again")).toEqual([
      { kind: "paragraph", text: "You owe Ben $8.00." },
      { kind: "list", items: ["Dinner on 2026-11-20", "Taxi"] },
      { kind: "paragraph", text: "Ask again" },
    ]);
  });

  it("keeps a plain answer as paragraphs without list punctuation", () => {
    expect(answerBlocks("No balances to check.")).toEqual([
      { kind: "paragraph", text: "No balances to check." },
    ]);
  });

  it("renders a real list and keeps dates unbroken", () => {
    const html = renderToStaticMarkup(
      createElement(AnswerBody, { body: "You owe Ben.\n- Dinner on 2026-11-20\n- Taxi" })
    );
    expect(html).toContain("<ul");
    expect(html).toContain("<li");
    expect(html).toContain("Dinner on <span class=\"whitespace-nowrap\">2026-11-20</span>");
    expect(html).not.toContain("- Dinner");
  });
});

describe("checked facts", () => {
  const record = {
    kind: "record" as const,
    id: "r14093",
    recordKind: "expense",
    recordId: 14093,
    title: "Harbor Lights Diner",
    date: "2026-12-04",
    group: { id: 7, name: "Eaters" },
    currency: "USD",
    amountCents: 4637,
    payer: { id: 1, name: "Mia" },
    shares: [
      { person: { id: 1, name: "Mia" }, cents: 1546 },
      { person: { id: 2, name: "Ben" }, cents: 1546 },
      { person: { id: 3, name: "Cat" }, cents: 1545 },
    ],
    href: "/groups/7?expense=14093",
    receiptHref: "/groups/7?expense=14093&receipt=8",
  };

  it("renders every part of a ledger record with its data hooks", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [record, { ...record, id: "r14094", recordId: 14094, payer: { id: 4, name: "Lia", username: "lia" } }] },
      currentGroupId: 7,
    }));
    expect(html).toContain('data-testid="ledger-breakdown"');
    expect(html).toContain("From your ledger · 2 records");
    expect(html).not.toContain("Checked against");
    expect(html).toContain('data-subject="expense:14093"');
    expect(html).toContain('data-payer-id="1"');
    expect(html).toContain('data-amount-cents="4637"');
    expect(html).toContain('data-currency="USD"');
    expect(html).toContain("Harbor Lights Diner");
    expect(html).toContain("$46.37");
    expect(html).toContain("paid by");
    expect(html).toContain("Mia");
    expect(html).toContain('data-share-person-id="2"');
    expect(html).toContain('data-share-cents="1546"');
    expect(html).toContain("/groups/7?expense=14093");
    expect(html).toContain("/groups/7?expense=14093&amp;receipt=8");
    expect(html).toContain("min-w-0");
  });

  it("distinguishes an expense and a payment that share a numeric id", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        subjects: [
          record,
          {
            ...record,
            id: "p14093",
            recordKind: "payment",
            title: "Payment to Ben",
            receiptHref: null,
          },
        ],
      },
    }));
    expect(html).toContain('data-subject="expense:14093"');
    expect(html).toContain('data-subject="payment:14093"');
  });

  it("shows usernames for two members with the same name", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{
        ...record,
        id: "r5",
        recordId: 5,
        shares: [
          { person: { id: 2, name: "Alex", username: "alex.chen" }, cents: 1500 },
          { person: { id: 3, name: "Alex", username: "alex.lee" }, cents: 1500 },
        ],
      }] },
    }));
    expect(html).toContain("alex.chen");
    expect(html).toContain("alex.lee");
  });

  it("renders a departed payer and participant as plain names and keeps the record", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{
        ...record,
        id: "r5",
        recordId: 5,
        title: "Depart dinner",
        payer: { id: 1061, name: "Dee", linkable: false },
        shares: [
          { person: { id: 1061, name: "Dee", linkable: false }, cents: 1500 },
          { person: { id: 2, name: "Ben", linkable: false }, cents: 1500 },
        ],
      }] },
    }));
    expect(html).toContain("Depart dinner");
    expect(html).toContain("Dee");
    expect(html).toContain("Ben");
    expect(html).not.toContain("/people/1061");
    expect(html).not.toContain("/people/2");
  });

  it("renders what-if balances with direction and a not-in-ledger label", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{
        kind: "balance" as const,
        id: "bwhat",
        person: { id: 2, name: "Ben" },
        scope: "group" as const,
        group: { id: 7, name: "Eaters" },
        currency: "USD",
        direction: "you_owe" as const,
        amountCents: 1749,
        contributing: [],
        groupBalancesHref: null,
        hypothetical: true,
      }, {
        kind: "balance" as const,
        id: "bwhat2",
        person: { id: 2, name: "Ben" },
        scope: "group" as const,
        group: { id: 7, name: "Eaters" },
        currency: "USD",
        direction: "owes_you" as const,
        amountCents: 1249,
        contributing: [],
        groupBalancesHref: null,
        hypothetical: true,
      }] },
    }));
    expect(html).toContain("What-if, not in your ledger");
    expect(html).toContain("You would owe");
    expect(html).toContain("would owe you");
    expect(html).toContain('data-what-if="true"');
  });

  it("puts the person after the verb for both directions and scopes", () => {
    const base = {
      kind: "balance" as const,
      person: { id: 2, name: "Bob" },
      scope: "group" as const,
      group: { id: 7, name: "Eaters" },
      currency: "USD",
      contributing: [],
      groupBalancesHref: null,
    };
    const youOwe = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{ ...base, id: "b1", direction: "you_owe" as const, amountCents: 3500 }] },
    }));
    const owesYou = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{ ...base, id: "b2", direction: "owes_you" as const, amountCents: 3500 }] },
    }));
    const outside = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{ ...base, id: "b3", scope: "outside_groups" as const, group: null, direction: "owes_you" as const, amountCents: 500 }] },
    }));
    const text = (html: string) => html.replace(/<[^>]+>/g, "");
    expect(text(youOwe)).toContain("You owe Bob $35.00 · Eaters");
    expect(text(owesYou)).toContain("Bob owes you $35.00 · Eaters");
    expect(text(outside)).toContain("Bob owes you $5.00 · Outside groups");
    expect(text(youOwe)).not.toContain("Bob you owe");
  });

  it("renders an inaccessible person as a plain name", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{
        kind: "balance" as const,
        id: "b9",
        person: { id: 1014, name: "Ben", linkable: false },
        scope: "outside_groups" as const,
        group: null,
        currency: "USD",
        direction: "owes_you" as const,
        amountCents: 500,
        contributing: [],
        groupBalancesHref: null,
      }] },
    }));
    expect(html).toContain("Ben");
    expect(html).not.toContain("/people/1014");
  });

  it("reports how many records were read when none match", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [], hiddenCount: 6 },
    }));
    expect(html).toContain("6 records read");
  });

  it("renders the assistant note apart from the fact sentences", () => {
    const html = renderToStaticMarkup(createElement(AnswerBody, {
      body: "Here is the picture.\n\nYou owe Bob $35.00 in Eaters.",
      note: "Here is the picture.",
    }));
    const text = html.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");
    expect(text).toContain("Assistant's note: Here is the picture.");
    expect(text).toContain("You owe Bob $35.00 in Eaters.");
    expect(text.match(/Here is the picture\./g)).toHaveLength(1);
  });

  it("labels share rows and avoids stray separators", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, { check: { subjects: [record] } }));
    const text = html.replace(/<[^>]+>/g, "");
    expect(text).toContain("share $15.46");
    expect(text).not.toContain(" ·  ·");
    expect(text).not.toMatch(/ ·\s*$/);
  });

  it("marks an old stored answer as not checked", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, { check: { subjects: [record], unchecked: true } }));
    expect(html).toContain("Not checked · stored before typed facts");
    expect(html).toContain('data-breakdown-state="not-checked"');
  });

  it("lists the exact contributing records of a balance", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        subjects: [{
          kind: "balance" as const,
          id: "b1014",
          person: { id: 1014, name: "Ben" },
          scope: "outside_groups" as const,
          group: null,
          currency: "USD",
          direction: "owes_you" as const,
          amountCents: 500,
          contributing: [{
            kind: "payment", recordId: 566, title: "Payment from Ben (2026-12-01)",
            href: "/people/1014?payment=566", amountCents: 500, currency: "USD",
          }],
          groupBalancesHref: null,
        }],
      },
    }));
    expect(html).toContain('data-subject="balance:1014"');
    expect(html).toContain("Outside groups");
    expect(html).toContain("/people/1014?payment=566");
  });

  it("lists prose figures that equal no value in these records", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [record], unsupported: ["$19.50"] },
    }));
    expect(html).toContain("Not found in the ledger records read for this answer");
    expect(html).toContain("$19.50");
  });

  it("gives every interactive breakdown link a 44px touch target", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [
        record,
        {
          kind: "balance" as const,
          id: "b1014",
          person: { id: 1014, name: "Ben" },
          scope: "outside_groups" as const,
          group: null,
          currency: "USD",
          direction: "owes_you" as const,
          amountCents: 500,
          contributing: [{ kind: "payment", recordId: 566, title: "Payment from Ben", href: "/people/1014?payment=566", amountCents: 500, currency: "USD" }],
          groupBalancesHref: null,
        },
        {
          kind: "aggregate" as const,
          id: "a12000",
          measure: "total_spend" as const,
          payer: null,
          scope: "all" as const,
          group: null,
          currency: "USD",
          amountCents: 12000,
          count: 2,
          records: [
            { kind: "expense", recordId: 14157, title: "Tie bus 5", href: "/groups/7?expense=14157", amountCents: 6000, currency: "USD" },
            { kind: "expense", recordId: 14158, title: "Tie bus 6", href: "/groups/7?expense=14158", amountCents: 6000, currency: "USD" },
          ],
        },
      ] },
    }));
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    expect(anchors.length).toBeGreaterThan(0);
    for (const anchor of anchors) expect(anchor).toContain("min-h-11");
  });

  it("lists a few aggregate record links and points the rest to Sources", () => {
    const records = Array.from({ length: 5 }, (_, index) => ({
      kind: "expense",
      recordId: 100 + index,
      title: `Tie bus ${index + 1}`,
      href: `/groups/7?expense=${100 + index}`,
      amountCents: 1000,
      currency: "USD",
    }));
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [{
        kind: "aggregate" as const,
        id: "a5000",
        measure: "total_spend" as const,
        payer: null,
        scope: "all" as const,
        group: null,
        currency: "USD",
        amountCents: 5000,
        count: 5,
        records,
      }] },
    }));
    expect(html).toContain("/groups/7?expense=100");
    expect(html).toContain("/groups/7?expense=102");
    expect(html).not.toContain("/groups/7?expense=103");
    expect(html).toContain("and 2 more in Sources");
  });

  it("uses a neutral heading when it lists figures not found in the records", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [], unsupported: ["$12.00"] },
    }));
    expect(html).toContain('data-breakdown-state="not-found"');
    expect(html).toContain("Not found in the ledger records read for this answer");
    expect(html).toContain("lucide-info");
    expect(html).not.toContain("lucide-shield-check");
  });

  it("keeps a legacy mismatch separate from ledger facts", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        status: "mismatch",
        facts: [{ text: "Ben owes you $5.00", scope: "group", groupId: 7, groupName: "Eaters", informational: false }],
        contradictions: ["Eaters: you owe Ben $5.00"],
        unverified: ["Eaters: you owe Ben $5.00"],
      },
    }));
    const text = html.replace(/&#x27;/g, "'");
    expect(text).toContain("Doesn't match your ledger");
    expect(text).toContain("Doesn't match");
    expect(text).not.toContain("From your ledger");
  });

  it("shows a legacy partial check with per-item unchecked badges", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        status: "partial",
        facts: [{ text: "Dinner was $50.00", scope: "record", groupId: 7, groupName: "Eaters", informational: false }],
        unverified: ["$12.00 tip"],
        unverifiedReasons: { "$12.00 tip": "ambiguous" },
      },
    }));
    const text = html.replace(/&#x27;/g, "'");
    expect(text).toContain("Not checked");
    expect(text).toContain("Couldn't tell which");
    expect(html).toContain("Dinner was $50.00");
  });

  it("still renders an old stored check without claiming the prose was checked", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: {
        status: "checked",
        facts: [{ text: "Eaters: you owe Ben $38.34", scope: "group", groupId: 1, groupName: "Eaters", informational: false }],
      },
    }));
    expect(html).toContain("From your ledger · 1 record");
    expect(html).toContain("Eaters: you owe Ben $38.34");
    expect(html).not.toContain("Checked against");
  });
});

describe("proposal history", () => {
  const pending: AiProposal = {
    draftId: 7,
    state: "pending",
    title: "Coffee",
    amountCents: 1850,
    currency: "USD",
    saved: null,
  };

  const saved: AiProposal = {
    draftId: 7,
    state: "saved",
    title: "Coffee",
    amountCents: 1850,
    currency: "USD",
    saved: {
      expenseId: 55,
      href: "/groups/1?expense=55",
      title: "Coffee",
      amountCents: 1950,
      currency: "USD",
      date: "2026-11-20",
      payerName: "Ada",
      shares: [
        { userId: 1, name: "Ada", amountCents: 975 },
        { userId: 2, name: "Ben", amountCents: 975 },
      ],
    },
  };

  it("claims a draft is not saved only while it is the active draft", () => {
    expect(proposalStatusLabel(pending, 7)).toBe("Draft - not saved yet");
    expect(proposalStatusLabel(pending, 8)).not.toBe("Draft - not saved yet");
  });

  it("renders saved with the stored shares and a link to the expense", () => {
    const html = renderToStaticMarkup(createElement(ProposalStatus, { proposal: saved, activeDraftId: null }));
    expect(html).toContain("Saved");
    expect(html).toContain("Saved shares");
    expect(html).toContain('href="/groups/1?expense=55"');
    expect(html).toContain("Ada");
    expect(html).toContain("Ben");
    expect(html).toContain("$9.75");
    expect(html).toContain("Saved with your edits");
    expect(proposalSavedWithEdits(saved)).toBe(true);
  });

  it("renders cancelled and replaced without claiming a save", () => {
    const cancelled = renderToStaticMarkup(createElement(ProposalStatus, {
      proposal: { ...pending, state: "cancelled" },
      activeDraftId: null,
    }));
    expect(cancelled).toContain("Cancelled - nothing was recorded");
    expect(cancelled).not.toContain("Saved shares");
    const replaced = renderToStaticMarkup(createElement(ProposalStatus, {
      proposal: { ...pending, state: "replaced" },
      activeDraftId: null,
    }));
    expect(replaced).toContain("Replaced by a later draft");
  });

  it("renders the pending label for the active draft", () => {
    const html = renderToStaticMarkup(createElement(ProposalStatus, { proposal: pending, activeDraftId: 7 }));
    expect(html).toContain("Draft - not saved yet");
  });

  it("collapses stale model prose behind Show original proposal", () => {
    const savedMessage = renderToStaticMarkup(createElement(ProposalMessage, {
      body: "It isn't saved yet, so check the preview and confirm it.",
      proposal: saved,
      activeDraftId: null,
    }));
    expect(savedMessage).toContain("Show original proposal");
    expect(savedMessage).not.toContain("It isn");
    const pendingMessage = renderToStaticMarkup(createElement(ProposalMessage, {
      body: "Check the preview before it is recorded.",
      proposal: pending,
      activeDraftId: 7,
    }));
    expect(pendingMessage).toContain("Check the preview before it is recorded.");
    expect(pendingMessage).not.toContain("Show original proposal");
  });
});

describe("message status", () => {
  it("treats only error as an error bubble", () => {
    expect(isErrorMessage("error")).toBe(true);
    expect(isErrorMessage("incomplete")).toBe(false);
    expect(isErrorMessage("streaming")).toBe(false);
    expect(isErrorMessage("complete")).toBe(false);
  });
});

describe("focus styling", () => {
  it("uses a length-based ring instead of the color-valued ring utility", () => {
    const source = readFileSync(new URL("../ai-expense-chat.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("ring-[var(--focus-ring)]");
    expect(source).toContain("ring-(length:--focus-ring)");
  });
});

describe("record chip labels", () => {
  it("turns an ISO date into a readable short date", () => {
    expect(dateText("2026-11-20")).toBe("Nov 20");
    expect(readableLabel("Internet (2026-11-20)")).toBe("Internet (Nov 20)");
  });

  it("leaves labels without dates intact", () => {
    expect(readableLabel("Dinner")).toBe("Dinner");
  });

  it("adds the group name for another group or a multi-group answer", () => {
    const link = {
      kind: "expense",
      label: "Internet (2026-11-20)",
      href: "/groups/9?expense=5",
      recordId: 5,
      groupId: 9,
      groupName: "Home",
    };
    expect(recordChipText(link, 7, 1)).toBe("Internet (Nov 20) · Home");
    expect(recordChipText({ ...link, groupId: 7, groupName: "Eaters" }, 7, 1)).toBe("Internet (Nov 20)");
    expect(recordChipText(link, 9, 2)).toBe("Internet (Nov 20) · Home");
    expect(recordChipText({ ...link, kind: "group", label: "Home", href: "/groups/9?tab=balances", recordId: 9 }, 7, 2)).toBe("Home");
  });
});

describe("source chip overflow", () => {
  const links = Array.from({ length: 11 }, (_, index) => ({
    kind: "expense",
    label: `Source ${index + 1}`,
    href: `/groups/1?expense=${index + 1}`,
    recordId: index + 1,
    groupId: 1,
    groupName: "Eaters",
  }));

  it("shows only the first four sources until expanded", () => {
    expect(visibleSourceLinks(links, false).map((link) => link.label)).toEqual([
      "Source 1",
      "Source 2",
      "Source 3",
      "Source 4",
    ]);
    expect(visibleSourceLinks(links, true)).toEqual(links);
  });

  it("counts the hidden sources and labels the toggle", () => {
    expect(sourceToggleText(11, false)).toBe("Show 7 more sources");
    expect(sourceToggleText(11, true)).toBe("Show fewer sources");
    expect(sourceToggleText(4, false)).toBe("Show 0 more sources");
  });

  it("shows the total count and a way to reach every source when the chips are capped", () => {
    const twelve = Array.from({ length: 12 }, (_, index) => ({
      kind: "expense",
      label: `Source ${index + 1}`,
      href: `/groups/1?expense=${index + 1}`,
      recordId: index + 1,
      groupId: 1,
      groupName: "Eaters",
    }));
    const html = renderToStaticMarkup(createElement(RecordLinks, {
      links: twelve,
      currentGroupId: 1,
      groupId: 1,
      messageId: 9,
      sourceCount: 55,
      contributorSourceCount: 55,
      contextSourceCount: 0,
    }));
    expect(html).toContain("55 records counted");
    expect(html).toContain("Show all 55 sources");
    expect(html).not.toContain("more sources");
    expect(html).toContain("Source 1");
    expect(html).not.toContain("Source 5");
  });

  it("renders no source summary or browser when the turn returned no evidence", () => {
    const empty = renderToStaticMarkup(createElement(RecordLinks, {
      links: [],
      currentGroupId: 1,
      groupId: 1,
      messageId: 9,
      sourceCount: 0,
    }));
    expect(empty).toBe("");
    const one = renderToStaticMarkup(createElement(RecordLinks, {
      links: [{
        kind: "expense",
        label: "Source 1",
        href: "/groups/1?expense=1",
        recordId: 1,
        groupId: 1,
        groupName: "Eaters",
      }],
      currentGroupId: 1,
      groupId: 1,
      messageId: 9,
      sourceCount: 0,
    }));
    expect(one).toContain("Source 1");
    expect(one).not.toContain("Showing");
    expect(one).not.toContain("Show all");
  });

  it("describes the sources when no chips are showing", () => {
    const html = renderToStaticMarkup(createElement(RecordLinks, {
      links: [],
      currentGroupId: 1,
      groupId: 1,
      messageId: 9,
      sourceCount: 8,
      contributorSourceCount: 7,
      contextSourceCount: 1,
    }));
    expect(html).toContain("7 records counted · 1 more used for context");
    expect(html).toContain("Show all 8 sources");
    expect(html).not.toContain("Showing 0 of");
  });

  it("says only what the collapsed source counts support", () => {
    expect(sourceBreakdownText(7, 1)).toBe("7 records counted · 1 more used for context");
    expect(sourceBreakdownText(7, 0)).toBe("7 records counted");
    expect(sourceBreakdownText(0, 8)).toBe("8 records used for context");
    expect(sourceBreakdownText(1, 0)).toBe("1 record counted");
    expect(sourceBreakdownText(0, 1)).toBe("1 record used for context");
    expect(sourceBreakdownText(0, 0)).toBe("");
  });

  it("shows plain sources without section headings when nothing was counted", () => {
    const items = [
      { ref: "activity:1", kind: "activity", label: "Context one", href: "/groups/1", contributes: false },
      { ref: "activity:2", kind: "activity", label: "Context two", href: "/groups/1", contributes: false },
    ];
    const html = renderToStaticMarkup(createElement(SourceGroups, { items, contributorTotal: 0, contextTotal: 2 }));
    expect(html).toContain("Context one");
    expect(html).not.toContain("Records counted in the answer");
    expect(html).not.toContain("Also used for context");
  });

  it("labels counted and context source sections when contributors exist", () => {
    const items = [
      { ref: "expense:1", kind: "expense", label: "Counted one", href: "/groups/1?expense=1", contributes: true },
      { ref: "activity:1", kind: "activity", label: "Context one", href: "/groups/1", contributes: false },
    ];
    const html = renderToStaticMarkup(createElement(SourceGroups, { items, contributorTotal: 1, contextTotal: 1 }));
    expect(html).toContain("Records counted in the answer (1)");
    expect(html).toContain("Also used for context (1)");
  });
});

describe("draft change summaries", () => {
  it("names an amount change in a before and after form", () => {
    const changes = draftChanges(draft({ amountCents: 1849 }), draft(), members, categories);
    expect(changes).toEqual(["Amount $18.50 → $18.49"]);
  });

  it("names title, payer, date, split, people and category changes", () => {
    const changes = draftChanges(
      draft({
        title: "Lunch",
        date: "2026-11-21",
        payerId: 1,
        splitMethod: "exact",
        participants: [{ userId: 1 }],
        categoryId: 4,
      }),
      draft(),
      members,
      categories
    );
    expect(changes).toContain("Title Dinner → Lunch");
    expect(changes).toContain("Date Nov 20 → Nov 21");
    expect(changes).toContain("Paid by Ben → Ada");
    expect(changes).toContain("Split Equally → Exact amounts");
    expect(changes).toContain("People Ada, Ben → Ada");
    expect(changes).toContain("Category Food → Travel");
  });

  it("says nothing when the fields equal the proposal", () => {
    expect(draftChanges(draft(), draft(), members, categories)).toEqual([]);
  });
});

describe("record link presses", () => {
  const linkTarget = { closest: (selector: string) => (selector === "a[href]" ? {} : null) } as unknown as EventTarget;
  const plainTarget = { closest: () => null } as unknown as EventTarget;

  it("keeps composer focus when a link in the conversation is pressed so the layout does not shift under the tap", () => {
    const pressed = { prevented: false };
    keepComposerFocusOnLinkPress({ target: linkTarget, preventDefault: () => { pressed.prevented = true; } });
    expect(pressed.prevented).toBe(true);
    const plain = { prevented: false };
    keepComposerFocusOnLinkPress({ target: plainTarget, preventDefault: () => { plain.prevented = true; } });
    expect(plain.prevented).toBe(false);
  });

  it("keeps focus for a touch pointer press on a link and ignores secondary presses", () => {
    const touch = { prevented: false };
    expect(keepComposerFocusOnLinkPress({
      target: linkTarget,
      type: "pointerdown",
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      preventDefault: () => { touch.prevented = true; },
    })).toBe(true);
    expect(touch.prevented).toBe(true);
    const rightClick = { prevented: false };
    expect(keepComposerFocusOnLinkPress({
      target: linkTarget,
      type: "pointerdown",
      button: 2,
      isPrimary: true,
      preventDefault: () => { rightClick.prevented = true; },
    })).toBe(false);
    expect(rightClick.prevented).toBe(false);
  });

  it("does not block text selection outside links", () => {
    const selection = { prevented: false };
    expect(keepComposerFocusOnLinkPress({
      target: plainTarget,
      type: "mousedown",
      button: 0,
      preventDefault: () => { selection.prevented = true; },
    })).toBe(false);
    expect(selection.prevented).toBe(false);
  });

  it("refocuses the composer after a keyboard-activated evidence link", () => {
    let focused = 0;
    expect(refocusComposerAfterLinkActivation(
      { target: linkTarget, button: 0 },
      () => { focused += 1; }
    )).toBe(true);
    expect(focused).toBe(1);
    expect(refocusComposerAfterLinkActivation(
      { target: linkTarget, button: 0, metaKey: true },
      () => { focused += 1; }
    )).toBe(false);
    expect(refocusComposerAfterLinkActivation(
      { target: plainTarget, button: 0 },
      () => { focused += 1; }
    )).toBe(false);
    expect(focused).toBe(1);
  });
});

describe("all sources paging", () => {
  const item = {
    ref: "expense:5",
    kind: "expense",
    label: "Dinner (2026-11-20)",
    date: "2026-11-20",
    amount: "70.40",
    currency: "USD",
    href: "/groups/1?expense=5",
  };

  it("says how many of all sources are shown and offers the full list", () => {
    expect(sourceSummaryText(12, 55)).toBe("Showing 12 of 55 sources");
    expect(sourceSectionText("contributor", 3, 3)).toBe("Records counted in the answer (3)");
    expect(sourceSectionText("context", 2, 2)).toBe("Also used for context (2)");
    expect(sourceSectionText("contributor", 50, 55)).toBe("Records counted in the answer (50 of 55)");
    expect(showAllSourcesText(55)).toBe("Show all 55 sources");
    const html = renderToStaticMarkup(createElement(SourceBrowser, { groupId: 1, messageId: 9, total: 55 }));
    expect(html).toContain("Show all 55 sources");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("aria-controls");
    expect(html).toContain(CHAT_ACTION_FOCUS.split(" ")[1]);
  });

  it("links every source with its date and amount", () => {
    const html = renderToStaticMarkup(createElement(SourceItemLink, { item }));
    expect(html).toContain('href="/groups/1?expense=5"');
    expect(html).toContain("Dinner (Nov 20)");
    expect(html).toContain("Nov 20");
    expect(html).toContain("$70.40");
    expect(sourceAmountText(item)).toBe("$70.40");
  });

  it("pages from the contract endpoint with an encoded cursor", () => {
    expect(messageSourcesPath(1, 9)).toBe("/api/groups/1/ai-chat/messages/9/sources");
    expect(messageSourcesPath(1, 9, "expense:5")).toBe(
      "/api/groups/1/ai-chat/messages/9/sources?after=expense%3A5"
    );
    expect(messageSourcesPath(1, 9, "expense:5", "America/Los_Angeles")).toBe(
      "/api/groups/1/ai-chat/messages/9/sources?after=expense%3A5&timeZone=America%2FLos_Angeles"
    );
    const first = mergeSourcePage([], { total: 55, items: [item], next: "expense:5" });
    expect(first.items).toEqual([item]);
    expect(first.next).toBe("expense:5");
    expect(first.contributorTotal).toBe(1);
    expect(first.contextTotal).toBe(0);
    const second = mergeSourcePage(first.items, {
      total: 55,
      contributorTotal: 50,
      contextTotal: 5,
      items: [{ ...item, ref: "expense:6", label: "Taxi" }],
      next: null,
    });
    expect(second.items.map((row) => row.ref)).toEqual(["expense:5", "expense:6"]);
    expect(second.total).toBe(55);
    expect(second.contributorTotal).toBe(50);
    expect(second.contextTotal).toBe(5);
  });
});

describe("all sources focus", () => {
  function focusHarness() {
    const log: string[] = [];
    const doc: { activeElement: unknown } = { activeElement: null };
    const make = (name: string) => {
      const element = {
        name,
        focus(options?: FocusOptions) {
          log.push(`${name}:${options?.preventScroll ? "prevent" : "scroll"}`);
          doc.activeElement = element;
        },
      };
      return element as unknown as HTMLElement;
    };
    const status = make("status");
    const button = make("button");
    const link = make("link");
    const region = {
      contains: (node: unknown) => node === status || node === link,
    } as unknown as HTMLElement;
    return { log, doc, region, status, button };
  }

  const pageItems = (start: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ref: `expense:${start + index}`,
      kind: "expense",
      label: `Source ${start + index}`,
      href: `/groups/1?expense=${start + index}`,
    }));

  it("keeps keyboard focus on the load more button after a page with more to come", () => {
    const first = mergeSourcePage([], {
      total: 77,
      items: pageItems(1, 50),
      next: "expense:50",
    });
    const { log, doc, region, status, button } = focusHarness();
    expect(restoreSourceBrowserFocus("keyboard", Boolean(first.next), region, status, button)).toBe(button);
    expect(doc.activeElement).toBe(button);
    expect(log).toEqual(["button:prevent"]);
  });

  it("moves keyboard focus inside the region when the final page removes the button", async () => {
    const pages = [
      { total: 77, items: pageItems(1, 50), next: "expense:50" },
      { total: 77, contributorTotal: 77, contextTotal: 0, items: pageItems(51, 27), next: null },
    ];
    const loadPage = async (after: string | null) => (after ? pages[1] : pages[0]);
    const first = mergeSourcePage([], await loadPage(null));
    const final = mergeSourcePage(first.items, await loadPage(first.next));
    const { log, doc, region, status } = focusHarness();
    expect(final.items).toHaveLength(77);
    expect(final.next).toBeNull();
    expect(restoreSourceBrowserFocus("keyboard", Boolean(final.next), region, status, null)).toBe(status);
    expect(doc.activeElement).toBe(status);
    expect(region.contains(doc.activeElement as Node)).toBe(true);
    expect(log).toEqual(["status:prevent"]);
  });

  it("does not move focus when the panel first opens or a pointer loads more", () => {
    const { log, doc, region, status, button } = focusHarness();
    expect(restoreSourceBrowserFocus("initial", true, region, status, button)).toBeNull();
    expect(restoreSourceBrowserFocus("pointer", false, region, status, button)).toBeNull();
    expect(doc.activeElement).toBeNull();
    expect(log).toEqual([]);
  });
});

describe("receipt location", () => {
  it("says the photo stays private and links to the chat message", () => {
    const html = renderToStaticMarkup(createElement(ReceiptLocationNote, { messageId: 42 }));
    expect(html).toContain("The receipt photo stays private in this chat and was not added to the expense.");
    expect(html).toContain('href="#ai-chat-message-42"');
    expect(html).toContain("View the photo in this chat");
    expect(messageAnchorId(42)).toBe("ai-chat-message-42");
  });

  it("puts the receipt note on the saved card", () => {
    const saved: AiProposal = {
      draftId: 7,
      state: "saved",
      title: "Coffee",
      amountCents: 1849,
      currency: "USD",
      saved: {
        expenseId: 55,
        href: "/groups/1?expense=55",
        title: "Coffee",
        amountCents: 1849,
        currency: "USD",
        date: "2026-11-20",
        payerName: "Ada",
        shares: [{ userId: 1, name: "Ada", amountCents: 1849 }],
      },
    };
    const html = renderToStaticMarkup(createElement(ProposalStatus, {
      proposal: saved,
      activeDraftId: null,
      receiptMessageId: 42,
    }));
    expect(html).toContain("The receipt photo stays private in this chat and was not added to the expense.");
    expect(html).toContain('href="#ai-chat-message-42"');
  });

  it("puts the receipt note on the recorded card after reload", () => {
    const html = renderToStaticMarkup(createElement(RecordedExpenseCard, {
      title: "Harbor Lights Diner",
      amountCents: 4637,
      currency: "USD",
      href: "/groups/1?expense=55",
      createdAt: "2026-12-06T04:49:00Z",
      receiptMessageId: 41,
    }));
    expect(html).toContain("Recorded");
    expect(html).toContain("The receipt photo stays private in this chat and was not added to the expense.");
    expect(html).toContain('href="#ai-chat-message-41"');
  });
});

describe("answer body markers", () => {
  it("never renders a raw marker", () => {
    expect(displayAnswerBody("They're all in the Orbit group [[group:23]], not Eaters.")).toBe(
      "They're all in the Orbit group, not Eaters."
    );
    expect(displayAnswerBody("They're all in the Orbit group [[group:23]], not Eaters.", [
      { kind: "group", label: "Orbit", href: "/groups/23?tab=balances", recordId: 23, groupId: 23 },
    ])).toBe("They're all in the Orbit group Orbit, not Eaters.");
    const html = renderToStaticMarkup(createElement(AnswerBody, {
      body: "They're all in the Orbit group [[group:23]], not Eaters.",
    }));
    expect(html).not.toContain("[[");
    expect(html).not.toContain("group:23");
  });
});

describe("chat action focus", () => {
  it("uses the app focus token with a length ring that beats the shared button ring", () => {
    expect(CHAT_ACTION_FOCUS).toContain("focus-visible:ring-(length:--focus-ring)!");
    expect(CHAT_ACTION_FOCUS).toContain("focus-visible:ring-accent!");
    const html = renderToStaticMarkup(createElement(Button, { className: CHAT_ACTION_FOCUS }, "Edit details"));
    expect(html).toContain("focus-visible:ring-[var(--focus-ring)]");
    expect(html).toContain("focus-visible:ring-(length:--focus-ring)!");
    const source = readFileSync(new URL("../ai-expense-chat.tsx", import.meta.url), "utf8");
    expect((source.match(/\$\{CHAT_ACTION_FOCUS\}/g) ?? []).length).toBeGreaterThanOrEqual(8);
    expect(source).toContain('className={CHAT_ACTION_FOCUS}');
  });
});

describe("duplicate ledger records in the card", () => {
  const base = {
    kind: "record" as const,
    recordKind: "expense",
    title: "Harbor Lights Diner",
    date: "2026-12-04",
    group: { id: 7, name: "Eaters" },
    currency: "USD",
    amountCents: 4637,
    payer: { id: 2, name: "Bob" },
    shares: [],
    href: "/groups/7?expense=14093",
    receiptHref: null,
  };

  it("shows a stable record number so identical receipts differ", () => {
    const html = renderToStaticMarkup(createElement(CheckedFacts, {
      check: { subjects: [
        { ...base, id: "r14093", recordId: 14093 },
        { ...base, id: "r14094", recordId: 14094, href: "/groups/7?expense=14094" },
      ] },
    }));
    expect(html).toContain("#14093");
    expect(html).toContain("#14094");
  });
});
