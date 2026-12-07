import { describe, expect, it } from "vitest";
import { extractMoneyMentions } from "../ai-answer-check";

describe("money mention extraction", () => {
  it("reads currency symbols and codes", () => {
    expect(extractMoneyMentions("Dinner was $50.00")).toEqual([
      { amountCents: 5000, currency: "USD", raw: "$50.00" },
    ]);
    expect(extractMoneyMentions("CA$12.50 and 12.00 EUR")).toEqual([
      { amountCents: 1250, currency: "CAD", raw: "CA$12.50" },
      { amountCents: 1200, currency: "EUR", raw: "12.00 EUR" },
    ]);
  });

  it("reads bare two-decimal amounts without inventing a currency", () => {
    expect(extractMoneyMentions("that was 19.50 total")).toEqual([
      { amountCents: 1950, currency: null, raw: "19.50" },
    ]);
  });
});
