import { describe, expect, it } from "vitest";
import { describeGroupHeaderBalance, describeGroupHeaderUnitBalances } from "../group-header-balance";

const names: Record<number, string> = {
  1: "Alex",
  2: "Maya",
  3: "Alex",
  4: "Jordan",
  5: "Sam",
  6: "Riley",
  7: "Casey",
};

const memberName = (id: number) => names[id] ?? "Someone";
const formatAmount = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const formatUnit = (cents: number, unit: string) => `${cents / 100} ${unit}${cents === 100 ? "" : "s"}`;

function describeBalance(overrides: Partial<Parameters<typeof describeGroupHeaderBalance>[0]> = {}) {
  return describeGroupHeaderBalance({
    meId: 1,
    myGroupBalance: 0,
    currency: "USD",
    myUnitsOpen: false,
    mySuggestions: [],
    memberName,
    formatAmount,
    ...overrides,
  });
}

describe("describeGroupHeaderBalance", () => {
  it("attributes a single payer obligation to the exact counterparty", () => {
    expect(describeBalance({
      myGroupBalance: -1800,
      mySuggestions: [{ from: 1, to: 2, amountCents: 1800 }],
    })).toEqual({ headline: "You owe Maya $18.00", breakdown: null, tone: "owe" });
  });

  it("attributes a single creditor obligation to the exact counterparty", () => {
    expect(describeBalance({
      meId: 2,
      myGroupBalance: 1800,
      mySuggestions: [{ from: 1, to: 2, amountCents: 1800 }],
    })).toEqual({ headline: "Alex owes you $18.00", breakdown: null, tone: "owed" });
  });

  it("never attributes a multiple-counterparty payer total to one person", () => {
    expect(describeBalance({
      myGroupBalance: -1800,
      mySuggestions: [
        { from: 1, to: 2, amountCents: 1000 },
        { from: 1, to: 3, amountCents: 800 },
      ],
    })).toEqual({
      headline: "You owe $18.00",
      breakdown: "To Maya $10.00 · Alex $8.00",
      tone: "owe",
    });
  });

  it("lists each incoming counterparty for a creditor with multiple debtors", () => {
    expect(describeBalance({
      meId: 1,
      myGroupBalance: 6000,
      mySuggestions: [
        { from: 4, to: 1, amountCents: 3000 },
        { from: 5, to: 1, amountCents: 3000 },
      ],
    })).toEqual({
      headline: "Owed to you $60.00",
      breakdown: "From Jordan $30.00 · Sam $30.00",
      tone: "owed",
    });
  });

  it("names the counterparty for a single simplified transfer", () => {
    expect(describeBalance({
      myGroupBalance: -1250,
      mySuggestions: [{ from: 1, to: 3, amountCents: 1250 }],
    })).toEqual({ headline: "You owe Alex $12.50", breakdown: null, tone: "owe" });
  });

  it("lists multiple simplified transfers without a single attribution", () => {
    expect(describeBalance({
      myGroupBalance: -2500,
      mySuggestions: [
        { from: 1, to: 2, amountCents: 1500 },
        { from: 1, to: 3, amountCents: 1000 },
      ],
    })).toEqual({
      headline: "You owe $25.00",
      breakdown: "To Maya $15.00 · Alex $10.00",
      tone: "owe",
    });
  });

  it("shows settled states for a zero balance", () => {
    expect(describeBalance()).toEqual({ headline: "Settled up", breakdown: null, tone: "neutral" });
    expect(describeBalance({ myUnitsOpen: true }))
      .toEqual({ headline: "Money settled", breakdown: null, tone: "neutral" });
  });

  it("does not use a single name when the suggestion total differs from the group balance", () => {
    expect(describeBalance({
      myGroupBalance: -1800,
      mySuggestions: [{ from: 1, to: 2, amountCents: 1000 }],
    })).toEqual({
      headline: "You owe $18.00",
      breakdown: "To Maya $10.00",
      tone: "owe",
    });
  });

  it("labels each direction when suggestions are mixed", () => {
    expect(describeBalance({
      myGroupBalance: -500,
      mySuggestions: [
        { from: 1, to: 2, amountCents: 1000 },
        { from: 3, to: 1, amountCents: 500 },
      ],
    })).toEqual({
      headline: "You owe $5.00",
      breakdown: "To Maya $10.00 · From Alex $5.00",
      tone: "owe",
    });
  });

  it("truncates more than three counterparties", () => {
    expect(describeBalance({
      myGroupBalance: -4000,
      mySuggestions: [
        { from: 1, to: 2, amountCents: 1000 },
        { from: 1, to: 3, amountCents: 1000 },
        { from: 1, to: 4, amountCents: 1000 },
        { from: 1, to: 5, amountCents: 1000 },
      ],
    })).toEqual({
      headline: "You owe $40.00",
      breakdown: "To Maya $10.00 · Alex $10.00 · Jordan $10.00 · +1 more",
      tone: "owe",
    });
    expect(describeBalance({
      myGroupBalance: 4000,
      mySuggestions: [
        { from: 2, to: 1, amountCents: 1000 },
        { from: 3, to: 1, amountCents: 1000 },
        { from: 4, to: 1, amountCents: 1000 },
        { from: 5, to: 1, amountCents: 1000 },
      ],
    })).toEqual({
      headline: "Owed to you $40.00",
      breakdown: "From Maya $10.00 · Alex $10.00 · Jordan $10.00 · +1 more",
      tone: "owed",
    });
  });
});

describe("describeGroupHeaderUnitBalances", () => {
  it("names a single counterparty on an owed unit", () => {
    expect(describeGroupHeaderUnitBalances({
      meId: 1,
      units: [{
        name: "drink",
        reconcile: true,
        nets: [{ userId: 1, netCents: -100 }, { userId: 2, netCents: 100 }],
        transfers: [{ from: 1, to: 2, amountCents: 100 }],
      }],
      memberName,
      formatAmount: formatUnit,
    })).toEqual([{ text: "You owe Maya 1 drink", tone: "owe" }]);
  });

  it("names a single counterparty who owes a unit", () => {
    expect(describeGroupHeaderUnitBalances({
      meId: 1,
      units: [{
        name: "drink",
        reconcile: false,
        nets: [{ userId: 1, netCents: 200 }, { userId: 2, netCents: -200 }],
        gross: [{ userId: 1, owesCents: 0, owedCents: 200 }],
        obligations: [{ from: 2, to: 1, amountCents: 200 }],
      }],
      memberName,
      formatAmount: formatUnit,
    })).toEqual([{ text: "Maya owes you 2 drinks", tone: "owed" }]);
  });

  it("omits the name when more than one counterparty is involved", () => {
    expect(describeGroupHeaderUnitBalances({
      meId: 1,
      units: [{
        name: "drink",
        reconcile: true,
        nets: [{ userId: 1, netCents: -300 }],
        transfers: [{ from: 1, to: 2, amountCents: 100 }, { from: 1, to: 4, amountCents: 200 }],
      }],
      memberName,
      formatAmount: formatUnit,
    })).toEqual([{ text: "You owe 3 drinks", tone: "owe" }]);
  });
});
