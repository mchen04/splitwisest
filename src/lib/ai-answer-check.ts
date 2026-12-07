import { CURRENCIES } from "./currencies";

const SYMBOL_CURRENCY: Record<string, string> = {
  "$": "USD",
  US$: "USD",
  "€": "EUR",
  "£": "GBP",
  "¥": "JPY",
  "₹": "INR",
  "₩": "KRW",
  "CA$": "CAD",
  "A$": "AUD",
  "MX$": "MXN",
  "NZ$": "NZD",
  "R$": "BRL",
  "CN¥": "CNY",
};

const CURRENCY_WORDS: Record<string, string> = {
  dollar: "USD",
  dollars: "USD",
  euro: "EUR",
  euros: "EUR",
  pound: "GBP",
  pounds: "GBP",
  yen: "JPY",
  won: "KRW",
  rupee: "INR",
  rupees: "INR",
};

const CODES = CURRENCIES.join("|");
const SYMBOL_PATTERN = "CA\\$|A\\$|MX\\$|NZ\\$|R\\$|CN¥|US\\$|\\$|€|£|¥|₹|₩";
const AMOUNT_PATTERN = "\\d[\\d,]*(?:\\.\\d{1,2})?";

function toCents(value: string): number {
  return Math.round(Number(value.replace(/,/g, "")) * 100);
}

function currencyForWord(word: string): string | null {
  const lower = word.toLowerCase();
  const mapped = CURRENCY_WORDS[lower];
  if (mapped) return mapped;
  return new RegExp(`^(?:${CODES})$`, "i").test(word) ? word.toUpperCase() : null;
}

function codeMentions(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.matchAll(new RegExp(`\\b(${CODES})\\b`, "gi"))) {
    const currency = currencyForWord(match[1]);
    if (currency) out.add(currency);
  }
  for (const match of text.matchAll(/\b(dollars?|euros?|pounds?|yen|won|rupees?)\b/gi)) {
    const currency = currencyForWord(match[1]);
    if (currency) out.add(currency);
  }
  return out;
}

function bareDollarCurrency(text: string): string {
  const dollarCodes = new Set(["USD", "CAD", "AUD", "MXN", "NZD", "BRL"]);
  const codes = [...codeMentions(text)].filter((code) => dollarCodes.has(code));
  return codes.length === 1 ? codes[0] : "USD";
}

export interface MoneyMention {
  amountCents: number;
  currency: string | null;
  raw: string;
}

interface Candidate {
  start: number;
  end: number;
  amountCents: number;
  currency: string | null;
  raw: string;
}

function collectCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  const prefix = new RegExp(`(${SYMBOL_PATTERN}|(?:${CODES}))\\s?(${AMOUNT_PATTERN})`, "gi");
  for (const match of text.matchAll(prefix)) {
    const symbol = match[1];
    const currency = SYMBOL_CURRENCY[symbol] ?? currencyForWord(symbol);
    let resolved = currency;
    if (symbol === "$" && currency === "USD") resolved = bareDollarCurrency(text);
    if (!resolved) continue;
    out.push({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      amountCents: toCents(match[2]),
      currency: resolved,
      raw: match[0],
    });
  }
  const suffix = new RegExp(`(?<![\\d.,])(${AMOUNT_PATTERN})\\s?(${CODES}|dollars?|euros?|pounds?|yen|won|rupees?)\\b`, "gi");
  for (const match of text.matchAll(suffix)) {
    const currency = currencyForWord(match[2]);
    if (!currency) continue;
    out.push({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      amountCents: toCents(match[1]),
      currency,
      raw: match[0],
    });
  }
  const bare = new RegExp(`(?<![\\d.,])(${AMOUNT_PATTERN})(?![\\d])`, "g");
  for (const match of text.matchAll(bare)) {
    if (!/\.\d{2}$/.test(match[1])) continue;
    out.push({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      amountCents: toCents(match[1]),
      currency: null,
      raw: match[0],
    });
  }
  out.sort((left, right) => left.start - right.start || right.end - left.end);
  const kept: Candidate[] = [];
  for (const candidate of out) {
    const previous = kept[kept.length - 1];
    if (previous && candidate.start < previous.end) {
      const better = (candidate.currency !== null && previous.currency === null) ||
        (Boolean(candidate.currency) === Boolean(previous.currency) && candidate.end - candidate.start > previous.end - previous.start);
      if (better) kept[kept.length - 1] = candidate;
      continue;
    }
    kept.push(candidate);
  }
  return kept;
}

export function extractMoneyMentions(text: string): MoneyMention[] {
  return collectCandidates(text).map((candidate) => ({
    amountCents: candidate.amountCents,
    currency: candidate.currency,
    raw: candidate.raw,
  }));
}

