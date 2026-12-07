import { describe, expect, it } from "vitest";
import {
  balancePreviewRows,
  directGroupBalanceNote,
  directPairPreviewLabel,
  directSettleToast,
  groupSettleToast,
  groupBalanceAfterRow,
  groupBalancePreviewLabel,
  pairPreviewLabel,
  prefillPairRemainingNote,
  recordPaymentWording,
  recordedPaymentNotice,
  settlementDialogTitle,
  signedMoney,
  thirdPartyEligibilityNote,
  unitBalancePreviewLabel,
} from "../settlement-copy";

describe("signedMoney", () => {
  it("keeps the sign unambiguous", () => {
    expect(signedMoney(0, "USD")).toBe("$0.00");
    expect(signedMoney(1000, "USD")).toBe("+$10.00");
    expect(signedMoney(-800, "USD")).toBe("-$8.00");
  });
});

describe("party wording", () => {
  it("handles the viewer paying a friend", () => {
    const parties = { meId: 1, payerId: 1, recipientId: 2, payerName: "Alex", recipientName: "Maya" };
    expect(recordPaymentWording(parties)).toBe("Record that you paid Maya");
    expect(settlementDialogTitle(parties)).toBe("Settle with Maya");
    expect(recordedPaymentNotice({ ...parties, amountText: "$10.00" })).toBe("Recorded $10.00 payment to Maya");
  });

  it("handles a friend paying the viewer", () => {
    const parties = { meId: 1, payerId: 2, recipientId: 1, payerName: "Maya", recipientName: "Alex" };
    expect(recordPaymentWording(parties)).toBe("Record that Maya paid you");
    expect(settlementDialogTitle(parties)).toBe("Settle with Maya");
    expect(recordedPaymentNotice({ ...parties, amountText: "$10.00" })).toBe("Recorded $10.00 payment from Maya");
  });

  it("handles a third-party payment between Ben and Cat", () => {
    const parties = { meId: 1, payerId: 2, recipientId: 3, payerName: "Ben", recipientName: "Cat" };
    expect(recordPaymentWording(parties)).toBe("Record that Ben paid Cat");
    expect(settlementDialogTitle(parties)).toBe("Record payment");
    expect(recordedPaymentNotice({ ...parties, amountText: "$10.00" })).toBe("Recorded Ben paid Cat $10.00");
  });

  it("uses the edit title for an existing payment", () => {
    expect(settlementDialogTitle({
      existing: true,
      meId: 1,
      payerId: 1,
      recipientId: 2,
      payerName: "Alex",
      recipientName: "Maya",
    })).toBe("Edit recorded payment");
  });

  it("explains third-party eligibility before submit", () => {
    expect(thirdPartyEligibilityNote("Maya", "Sam"))
      .toBe("You can only record payments you made or received — ask Maya or Sam to record it.");
  });
});

describe("preview labels", () => {
  it("names group, pair and unit scopes", () => {
    expect(groupBalancePreviewLabel("Trip", "USD")).toBe("Trip · Group balance (USD)");
    expect(groupBalancePreviewLabel(undefined, "USD")).toBe("Group balance (USD)");
    expect(pairPreviewLabel("Trip", "Maya", "USD")).toBe("Trip · Payment with Maya (USD)");
    expect(unitBalancePreviewLabel("Trip", "Maya", "drinks")).toBe("Trip · Maya (drinks)");
    expect(directPairPreviewLabel("Trip", "Maya", "USD")).toBe("Trip · with Maya (USD)");
    expect(directPairPreviewLabel(null, "Maya", "USD")).toBe("Direct · with Maya (USD)");
    expect(groupBalancePreviewLabel("Eaters", "drinks")).toBe("Eaters · Group balance (drinks)");
  });
});

describe("three-person group previews", () => {
  const alexOwes = -1800;
  const mayaIsOwed = 1000;
  const samIsOwed = 800;
  const parties = { meId: 1, payerId: 1, recipientId: 2, payerName: "Alex", recipientName: "Maya" };

  it("moves Alex from owing $18 to owing $8 after paying Maya $10", () => {
    const rows = balancePreviewRows({
      ...parties,
      payerBefore: alexOwes,
      recipientBefore: mayaIsOwed,
      amountCents: 1000,
    });
    expect(rows).toEqual([
      { label: "Your balance", before: -1800, after: -800 },
      { label: "Maya’s balance", before: 1000, after: 0 },
    ]);
    expect(prefillPairRemainingNote({
      meId: 1,
      payerId: 1,
      recipientId: 2,
      otherPartyName: "Maya",
      mineBefore: alexOwes,
      paid: 1000,
      currency: "USD",
      groupName: "Trip",
    })).toBe("Settles your balance with Maya. -$8.00 remains in Trip.");
  });

  it("shows the same remaining group balance in the custom preview", () => {
    const rows = balancePreviewRows({
      meId: 1,
      payerId: 1,
      recipientId: 3,
      payerName: "Alex",
      recipientName: "Sam",
      payerBefore: alexOwes,
      recipientBefore: samIsOwed,
      amountCents: 800,
    });
    expect(rows).toEqual([
      { label: "Your balance", before: -1800, after: -1000 },
      { label: "Sam’s balance", before: 800, after: 0 },
    ]);
  });

  it("clears the viewer's credit when a friend pays them", () => {
    const rows = balancePreviewRows({
      meId: 1,
      payerId: 2,
      recipientId: 1,
      payerName: "Maya",
      recipientName: "Alex",
      payerBefore: -1000,
      recipientBefore: 1000,
      amountCents: 1000,
    });
    expect(rows).toEqual([
      { label: "Maya’s balance", before: -1000, after: 0 },
      { label: "Your balance", before: 1000, after: 0 },
    ]);
    expect(prefillPairRemainingNote({
      meId: 1,
      payerId: 2,
      recipientId: 1,
      otherPartyName: "Maya",
      mineBefore: 1000,
      paid: 1000,
      currency: "USD",
      groupName: "Trip",
    })).toBeNull();
  });

  it("uses both party names in a third-party preview", () => {
    const rows = balancePreviewRows({
      meId: 1,
      payerId: 2,
      recipientId: 3,
      payerName: "Ben",
      recipientName: "Cat",
      payerBefore: -500,
      recipientBefore: 500,
      amountCents: 500,
    });
    expect(rows).toEqual([
      { label: "Ben’s balance", before: -500, after: 0 },
      { label: "Cat’s balance", before: 500, after: 0 },
    ]);
  });

  it("stays quiet when the viewer is not a party", () => {
    expect(prefillPairRemainingNote({
      meId: 1,
      payerId: 2,
      recipientId: 3,
      otherPartyName: "Ben and Cat",
      mineBefore: 0,
      paid: 500,
      currency: "USD",
      groupName: "Trip",
    })).toBeNull();
  });

  it("calculates the remaining balance for each chooser row", () => {
    expect(groupBalanceAfterRow(-1800, 1, 1, 1000)).toBe(-800);
    expect(groupBalanceAfterRow(1800, 2, 1, 800)).toBe(1000);
  });
});

describe("direct settlement group remainder", () => {
  it("warns when another group balance remains", () => {
    const note = directGroupBalanceNote({
      mine: -1800,
      iPay: true,
      cents: 1000,
      friendName: "Maya",
      groupName: "Trip",
      currency: "USD",
    });
    expect(note).toBe("Settles your balance with Maya. Your Trip group balance moves from −$18.00 to −$8.00.");
    expect(note).not.toContain("-$");
  });

  it("does not warn when the group balance clears", () => {
    expect(directGroupBalanceNote({
      mine: -1000,
      iPay: true,
      cents: 1000,
      friendName: "Maya",
      groupName: "Trip",
      currency: "USD",
    })).toBeNull();
  });
});

describe("group settle toast", () => {
  const base = {
    amountText: "$10.00",
    meId: 1,
    payerId: 1,
    recipientId: 2,
    payerName: "Alex",
    recipientName: "Maya",
    groupName: "Trip",
    currency: "USD",
    groupLoaded: true,
  };

  it("uses plain wording for a remaining debt", () => {
    const toast = groupSettleToast({ ...base, afterCents: -800 });
    expect(toast).toBe("Recorded $10.00 payment to Maya · You still owe $8.00 in Trip");
    expect(toast).not.toContain("-$");
    expect(toast).not.toContain("balance -");
  });

  it("uses plain wording for remaining credit", () => {
    expect(groupSettleToast({
      ...base,
      payerId: 2,
      recipientId: 1,
      payerName: "Maya",
      recipientName: "Alex",
      afterCents: 800,
    })).toBe("Recorded $10.00 payment from Maya · You’re still owed $8.00 in Trip");
  });

  it("names settled cash with open units still open", () => {
    expect(groupSettleToast({ ...base, amountText: "$18.00", afterCents: 0, openUnitsSummary: "1 drink" }))
      .toBe("Recorded $18.00 payment to Maya · Trip USD balance settled · 1 drink still open");
  });

  it("names settled cash without open units", () => {
    expect(groupSettleToast({ ...base, amountText: "$18.00", afterCents: 0, openUnitsSummary: null }))
      .toBe("Recorded $18.00 payment to Maya · Trip USD balance settled");
    expect(groupSettleToast({ ...base, amountText: "$18.00", afterCents: 0, openUnitsSummary: "   " }))
      .toBe("Recorded $18.00 payment to Maya · Trip USD balance settled");
  });

  it("cuts the settled claim down to the viewer when another pair still owes cash", () => {
    expect(groupSettleToast({ ...base, amountText: "$18.00", afterCents: 0, groupAllUsdSettled: true }))
      .toBe("Recorded $18.00 payment to Maya · Trip USD balance settled");
    expect(groupSettleToast({ ...base, amountText: "$18.00", afterCents: 0, groupAllUsdSettled: false }))
      .toBe("Recorded $18.00 payment to Maya · Your Trip USD balance is settled");
  });

  it("keeps an open unit owed to someone other than the last payee visible", () => {
    expect(groupSettleToast({
      ...base,
      amountText: "$18.00",
      afterCents: 0,
      groupAllUsdSettled: false,
      openUnitsSummary: "1 drink",
    })).toBe("Recorded $18.00 payment to Maya · Your Trip USD balance is settled · 1 drink still open");
  });

  it("falls back to the group name without loaded balances", () => {
    expect(groupSettleToast({ ...base, groupLoaded: false })).toBe("Recorded $10.00 payment to Maya · Trip");
  });

  it("distinguishes unit payments from cash", () => {
    expect(groupSettleToast({ ...base, amountText: "3 drinks", unitName: "drinks", groupLoaded: false }))
      .toBe("Recorded 3 drinks payment to Maya · Trip (drinks; cash balances unchanged)");
  });

  it("leaves out the group name when there is no group", () => {
    expect(groupSettleToast({ ...base, groupName: undefined, afterCents: -800 }))
      .toBe("Recorded $10.00 payment to Maya · You still owe $8.00");
  });
});

describe("direct settle toast", () => {
  const base = {
    amountText: "$10.00",
    direction: "i-paid" as const,
    friendName: "Maya",
    groupName: "Trip",
    kind: "money" as const,
    groupLoaded: true,
    currency: "USD",
  };

  it("reports zero only when the group balance is proven zero", () => {
    expect(directSettleToast({ ...base, afterCents: 0 })).toBe("Recorded $10.00 payment to Maya · Trip USD balance settled");
  });

  it("names open units when the group cash balance settles", () => {
    expect(directSettleToast({ ...base, afterCents: 0, openUnitsSummary: "1 drink" }))
      .toBe("Recorded $10.00 payment to Maya · Trip USD balance settled · 1 drink still open");
  });

  it("cuts the settled claim down to the viewer when another pair still owes cash", () => {
    expect(directSettleToast({ ...base, afterCents: 0, groupAllUsdSettled: true }))
      .toBe("Recorded $10.00 payment to Maya · Trip USD balance settled");
    expect(directSettleToast({ ...base, afterCents: 0, groupAllUsdSettled: false }))
      .toBe("Recorded $10.00 payment to Maya · Your Trip USD balance is settled");
  });

  it("keeps an open unit owed to someone other than the last payee visible", () => {
    expect(directSettleToast({ ...base, afterCents: 0, groupAllUsdSettled: false, openUnitsSummary: "1 drink" }))
      .toBe("Recorded $10.00 payment to Maya · Your Trip USD balance is settled · 1 drink still open");
  });

  it("reports the remaining group balance instead of zero", () => {
    const toast = directSettleToast({ ...base, afterCents: -800 });
    expect(toast).toBe("Recorded $10.00 payment to Maya · You still owe $8.00 in Trip");
    expect(toast).not.toContain("-$");
    expect(toast).not.toContain("with Maya settled");
  });

  it("uses plain wording for a remaining credit", () => {
    expect(directSettleToast({ ...base, direction: "they-paid", afterCents: 800 }))
      .toBe("Recorded $10.00 payment from Maya · You’re still owed $8.00 in Trip");
  });

  it("falls back when the group detail is still loading", () => {
    expect(directSettleToast({ ...base, groupLoaded: false })).toBe("Recorded $10.00 payment to Maya · with Maya settled in Trip");
  });

  it("handles a direct balance and money paid to the viewer", () => {
    expect(directSettleToast({ ...base, groupName: null })).toBe("Recorded $10.00 payment to Maya · direct balance updated");
    expect(directSettleToast({ ...base, direction: "they-paid", groupName: null })).toBe("Recorded $10.00 payment from Maya · direct balance updated");
  });

  it("uses unit wording without claiming a cash balance", () => {
    expect(directSettleToast({
      ...base,
      amountText: "3 drinks",
      kind: "unit",
      groupLoaded: false,
    })).toBe("Recorded 3 drinks to Maya · Trip · cash balances unchanged");
  });
});
