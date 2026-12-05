import { CURRENCIES, currencyStep, validateCurrencyAmount } from "./currencies";
import { invalidInput } from "./errors";
import { computeItemizedShares, computeShares, fmtMoney, splitEqual, type SplitMethod } from "./money";

export type AiDraftAction = "clarify" | "propose_draft" | "cancel_draft" | "chat";

export interface AiDraftParticipant {
  userId: number;
  value?: number;
}

export interface AiDraftItem {
  name: string;
  amountCents: number;
  participantIds: number[];
}

export interface AiDraftInput {
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  payerId: number;
  categoryId: number | null;
  notes: string;
  splitMethod: SplitMethod;
  participants: AiDraftParticipant[];
  items?: AiDraftItem[];
  itemizedTaxCents?: number;
  itemizedTipCents?: number;
}

export interface AiComputedShare {
  userId: number;
  shareCents: number;
}

export interface AiRoundingRecipient {
  userId: number;
  extraUnits: number;
  extraCents: number;
}

export interface AiRoundingSummary {
  remainderUnits: number;
  remainderCents: number;
  recipients: AiRoundingRecipient[];
  note: string;
}

export interface AiDraftPreview {
  totalCents: number;
  currency: string;
  computedShares: AiComputedShare[];
  roundingSummary: AiRoundingSummary | null;
}

export type DraftCoercion =
  | { ok: true; draft: AiDraftInput }
  | { ok: false; reason: string };

const SPLIT_METHODS: SplitMethod[] = ["equal", "exact", "percentage", "shares", "itemized"];

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isWholeDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function coerceDraft(raw: unknown): DraftCoercion {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "the expense details were not a JSON object" };
  }
  const source = raw as Record<string, unknown>;
  const title = typeof source.title === "string" ? source.title.trim() : "";
  if (!title || title.length > 120) return { ok: false, reason: "the title was missing or too long" };
  if (!isPositiveInt(source.amountCents) || source.amountCents > 100_000_000_000) {
    return { ok: false, reason: "the total was not a positive whole number of cents" };
  }
  if (typeof source.currency !== "string" || !CURRENCIES.includes(source.currency)) {
    return { ok: false, reason: "the currency was not supported" };
  }
  if (typeof source.date !== "string" || !isWholeDate(source.date)) {
    return { ok: false, reason: "the date was not a real calendar day" };
  }
  if (!isPositiveInt(source.payerId)) return { ok: false, reason: "the payer was missing" };
  if (source.categoryId !== undefined && source.categoryId !== null && !isPositiveInt(source.categoryId)) {
    return { ok: false, reason: "the category was invalid" };
  }
  const notes = typeof source.notes === "string" ? source.notes.slice(0, 2000) : "";
  if (typeof source.splitMethod !== "string" || !SPLIT_METHODS.includes(source.splitMethod as SplitMethod)) {
    return { ok: false, reason: "the split method was not recognized" };
  }
  if (!Array.isArray(source.participants) || source.participants.length === 0) {
    return { ok: false, reason: "no participants were listed" };
  }
  const participants: AiDraftParticipant[] = [];
  for (const entry of source.participants) {
    if (!entry || typeof entry !== "object") return { ok: false, reason: "a participant entry was invalid" };
    const row = entry as Record<string, unknown>;
    if (!isPositiveInt(row.userId)) return { ok: false, reason: "a participant id was invalid" };
    if (row.value !== undefined && !finiteNonNegative(row.value)) {
      return { ok: false, reason: "a participant value was negative or not a number" };
    }
    participants.push(row.value === undefined ? { userId: row.userId } : { userId: row.userId, value: row.value });
  }
  let items: AiDraftItem[] | undefined;
  if (source.items !== undefined) {
    if (!Array.isArray(source.items)) return { ok: false, reason: "the item list was invalid" };
    items = [];
    for (const entry of source.items) {
      if (!entry || typeof entry !== "object") return { ok: false, reason: "an item entry was invalid" };
      const row = entry as Record<string, unknown>;
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!name || name.length > 120) return { ok: false, reason: "an item name was missing or too long" };
      if (typeof row.amountCents !== "number" || !Number.isInteger(row.amountCents) || row.amountCents < 0) {
        return { ok: false, reason: "an item amount was not a whole number of cents" };
      }
      if (!Array.isArray(row.participantIds) || row.participantIds.length === 0) {
        return { ok: false, reason: "an item had no participants" };
      }
      const participantIds: number[] = [];
      for (const id of row.participantIds) {
        if (!isPositiveInt(id)) return { ok: false, reason: "an item participant id was invalid" };
        participantIds.push(id);
      }
      items.push({ name, amountCents: row.amountCents, participantIds });
    }
  }
  for (const key of ["itemizedTaxCents", "itemizedTipCents"] as const) {
    const value = source[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 0)) {
      return { ok: false, reason: "tax or tip was not a whole number of cents" };
    }
  }
  return {
    ok: true,
    draft: {
      title,
      amountCents: source.amountCents,
      currency: source.currency,
      date: source.date,
      payerId: source.payerId,
      categoryId: isPositiveInt(source.categoryId) ? source.categoryId : null,
      notes,
      splitMethod: source.splitMethod as SplitMethod,
      participants,
      ...(items ? { items } : {}),
      ...(typeof source.itemizedTaxCents === "number" ? { itemizedTaxCents: source.itemizedTaxCents } : {}),
      ...(typeof source.itemizedTipCents === "number" ? { itemizedTipCents: source.itemizedTipCents } : {}),
    },
  };
}

export function normalizeDraftInput(raw: unknown, memberIds: Set<number>): AiDraftInput {
  const coerced = coerceDraft(raw);
  if (!coerced.ok) invalidInput(`Please confirm the exact numbers: ${coerced.reason}.`);
  const draft = coerced.draft;
  if (!memberIds.has(draft.payerId)) invalidInput("Please confirm the exact numbers: the payer is not in this group.");
  const declared = new Set<number>();
  for (const participant of draft.participants) {
    if (!memberIds.has(participant.userId)) {
      invalidInput("Please confirm the exact numbers: a participant is not in this group.");
    }
    if (declared.has(participant.userId)) invalidInput("Please confirm the exact numbers: a participant is listed twice.");
    declared.add(participant.userId);
  }
  if (draft.splitMethod === "itemized") {
    if (!draft.items || draft.items.length === 0) {
      invalidInput("Please confirm the exact numbers: itemized expenses need at least one item.");
    }
    for (const item of draft.items!) {
      const seen = new Set<number>();
      for (const id of item.participantIds) {
        if (!memberIds.has(id)) invalidInput("Please confirm the exact numbers: an item participant is not in this group.");
        if (!declared.has(id)) invalidInput("Please confirm the exact numbers: an item participant is not listed as a participant.");
        if (seen.has(id)) invalidInput("Please confirm the exact numbers: an item lists a participant twice.");
        seen.add(id);
      }
    }
  } else {
    validateCurrencyAmount(draft.amountCents, draft.currency);
  }
  computeDraftShares(draft);
  return draft;
}

function sharesFor(draft: AiDraftInput): Map<number, number> {
  const step = currencyStep(draft.currency);
  if (draft.splitMethod === "itemized") {
    return computeItemizedShares(
      draft.amountCents,
      draft.items ?? [],
      { taxCents: draft.itemizedTaxCents, tipCents: draft.itemizedTipCents },
      step
    );
  }
  return computeShares(draft.splitMethod, draft.amountCents, draft.participants, step);
}

export function computeDraftShares(draft: AiDraftInput): Map<number, number> {
  return sharesFor(draft);
}

function decimalWeights(values: number[]): bigint[] {
  const decimals = values.map((value) => {
    if (!Number.isFinite(value) || value < 0) invalidInput("Weights must be finite and nonnegative");
    const [coefficient, exponent = "0"] = String(value).split("e");
    const [whole, fraction = ""] = coefficient.split(".");
    return { digits: BigInt(whole + fraction), places: fraction.length - Number(exponent) };
  });
  const places = Math.max(0, ...decimals.map((entry) => entry.places));
  const power = (exponent: number) => BigInt(10) ** BigInt(exponent);
  return decimals.map((entry) => entry.digits * power(places - entry.places));
}

function proportionalBonuses(weights: number[], totalUnits: bigint): number[] {
  const integers = decimalWeights(weights);
  const totalWeight = integers.reduce((sum, weight) => sum + weight, BigInt(0));
  if (totalWeight <= BigInt(0)) invalidInput("Total weight must be positive");
  const rows = integers.map((weight, index) => {
    const numerator = totalUnits * weight;
    return { index, floor: numerator / totalWeight, frac: numerator % totalWeight };
  });
  let leftover = totalUnits - rows.reduce((sum, row) => sum + row.floor, BigInt(0));
  const byFraction = [...rows].sort((a, b) => (a.frac > b.frac ? -1 : a.frac < b.frac ? 1 : 0));
  const bonus = new Array<number>(weights.length).fill(0);
  for (const row of byFraction) {
    if (leftover > BigInt(0)) {
      bonus[row.index] = 1;
      leftover--;
    }
  }
  return bonus;
}

function equalBonuses(count: number, totalUnits: bigint): number[] {
  const base = totalUnits / BigInt(count);
  let remainder = Number(totalUnits - base * BigInt(count));
  const bonuses = new Array<number>(count).fill(0);
  for (let index = 0; index < count && remainder > 0; index++) {
    bonuses[index] = 1;
    remainder--;
  }
  return bonuses;
}

interface BonusTally {
  order: number[];
  extra: Map<number, number>;
}

function addBonus(tally: BonusTally, userId: number, units: number) {
  if (units <= 0) return;
  if (!tally.extra.has(userId)) tally.order.push(userId);
  tally.extra.set(userId, (tally.extra.get(userId) ?? 0) + units);
}

function itemizedRounding(draft: AiDraftInput, step: number): BonusTally {
  const tally: BonusTally = { order: [], extra: new Map() };
  const items = draft.items ?? [];
  for (const item of items) {
    const units = BigInt(Math.round(item.amountCents / step));
    const bonuses = equalBonuses(item.participantIds.length, units);
    item.participantIds.forEach((userId, index) => addBonus(tally, userId, bonuses[index]));
  }
  const adjustmentTotal = (draft.itemizedTaxCents ?? 0) + (draft.itemizedTipCents ?? 0);
  if (adjustmentTotal > 0) {
    const subtotals = new Map<number, number>();
    for (const item of items) {
      for (const [userId, cents] of splitEqual(item.amountCents, item.participantIds, step)) {
        subtotals.set(userId, (subtotals.get(userId) ?? 0) + cents);
      }
    }
    const entries = [...subtotals.entries()];
    if (entries.length > 0) {
      const bonuses = proportionalBonuses(entries.map(([, cents]) => cents), BigInt(Math.round(adjustmentTotal / step)));
      entries.forEach(([userId], index) => addBonus(tally, userId, bonuses[index]));
    }
  }
  return tally;
}

export function computeRoundingSummary(draft: AiDraftInput): AiRoundingSummary | null {
  const step = currencyStep(draft.currency);
  const totalUnits = BigInt(Math.round(draft.amountCents / step));
  let tally: BonusTally = { order: [], extra: new Map() };
  if (draft.splitMethod === "exact") return null;
  if (draft.splitMethod === "itemized") {
    tally = itemizedRounding(draft, step);
  } else if (draft.splitMethod === "equal") {
    const bonuses = equalBonuses(draft.participants.length, totalUnits);
    draft.participants.forEach((participant, index) => addBonus(tally, participant.userId, bonuses[index]));
  } else {
    const bonuses = proportionalBonuses(draft.participants.map((participant) => participant.value ?? 0), totalUnits);
    draft.participants.forEach((participant, index) => addBonus(tally, participant.userId, bonuses[index]));
  }
  const recipients: AiRoundingRecipient[] = tally.order.map((userId) => ({
    userId,
    extraUnits: tally.extra.get(userId) ?? 0,
    extraCents: (tally.extra.get(userId) ?? 0) * step,
  }));
  const remainderUnits = recipients.reduce((sum, recipient) => sum + recipient.extraUnits, 0);
  if (remainderUnits === 0) return null;
  const remainderCents = remainderUnits * step;
  return {
    remainderUnits,
    remainderCents,
    recipients,
    note: `${fmtMoney(remainderCents, draft.currency)} of rounding remainder was assigned to keep shares exact.`,
  };
}

export function buildDraftPreview(draft: AiDraftInput): AiDraftPreview {
  validateCurrencyAmount(draft.amountCents, draft.currency);
  const shares = sharesFor(draft);
  return {
    totalCents: draft.amountCents,
    currency: draft.currency,
    computedShares: [...shares.entries()].map(([userId, shareCents]) => ({ userId, shareCents })),
    roundingSummary: computeRoundingSummary(draft),
  };
}

export interface ParsedModelOutput {
  reply: string;
  action: AiDraftAction;
  questions: string[];
  draft: unknown | null;
}

const FALLBACK_REPLY = "I could not read that as an expense yet. Could you restate the amount, who paid, and who shares it?";

export function parseModelOutput(raw: string): ParsedModelOutput {
  const text = (raw ?? "").trim();
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return { reply: (text || FALLBACK_REPLY).slice(0, 4000), action: "chat", questions: [], draft: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    return { reply: (text || FALLBACK_REPLY).slice(0, 4000), action: "chat", questions: [], draft: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { reply: FALLBACK_REPLY, action: "chat", questions: [], draft: null };
  }
  const source = parsed as Record<string, unknown>;
  const action = typeof source.action === "string" && ["clarify", "propose_draft", "cancel_draft", "chat"].includes(source.action)
    ? (source.action as AiDraftAction)
    : "chat";
  const reply = typeof source.reply === "string" && source.reply.trim() ? source.reply.trim().slice(0, 4000) : FALLBACK_REPLY;
  const questions = Array.isArray(source.questions)
    ? source.questions
        .filter((question): question is string => typeof question === "string" && question.trim().length > 0)
        .slice(0, 5)
        .map((question) => question.trim().slice(0, 300))
    : [];
  return { reply, action, questions, draft: source.draft ?? null };
}

export function clarificationReply(reason: string): string {
  return `I need to confirm the exact numbers before this can be recorded: ${reason}. Could you recheck the total, who paid, and who shares it?`;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonicalize(entry)]);
    return Object.fromEntries(entries);
  }
  return value;
}

export const STALE_PREVIEW_MESSAGE = "This preview changed in another tab. Review the latest preview before recording.";

export function draftContentEquals(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}
