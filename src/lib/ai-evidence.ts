import { extractMoneyMentions } from "./ai-answer-check";
import { fmtMoney } from "./money";

export interface EvidencePerson {
  id: number;
  name: string;
  username?: string | null;
  linkable?: boolean;
}

export interface EvidenceShare {
  person: EvidencePerson;
  cents: number;
}

export interface EvidenceContribution {
  kind: string;
  recordId: number;
  title: string;
  href: string;
  amountCents: number;
  currency: string;
  date?: string | null;
  payer?: EvidencePerson | null;
  payerId?: number | null;
  recipientId?: number | null;
  viewerShareCents?: number;
  counterpartyShareCents?: number;
  viewerId?: number;
  counterpartyId?: number;
  effectCents?: number;
}

export interface EvidenceGroup {
  id: number;
  name: string;
}

export interface RecordSubject {
  kind: "record";
  id: string;
  recordKind: string;
  recordId: number;
  title: string;
  date: string | null;
  group: EvidenceGroup | null;
  currency: string;
  amountCents: number;
  payer: EvidencePerson | null;
  shares: EvidenceShare[];
  href: string;
  receiptHref: string | null;
  detail?: string;
}

export interface BalanceSubject {
  kind: "balance";
  id: string;
  person: EvidencePerson;
  scope: "group" | "outside_groups";
  group: EvidenceGroup | null;
  currency: string;
  direction: "you_owe" | "owes_you" | "settled";
  amountCents: number;
  contributing: EvidenceContribution[];
  contributingRefs?: string[];
  contributingHidden?: number;
  recordsTotal?: number;
  reconciledCents?: number;
  nettingDeltaCents?: number;
  driftCents?: number;
  partialCoverage?: boolean;
  simplified?: boolean;
  groupBalancesHref: string | null;
  hypothetical?: boolean;
}

export type AggregateMeasure =
  | "total_spend"
  | "your_share"
  | "paid_by"
  | "you_owe_total"
  | "owed_to_you_total"
  | "what_if";

export interface AggregateSubject {
  kind: "aggregate";
  id: string;
  measure: AggregateMeasure;
  payer: EvidencePerson | null;
  scope: "group" | "across_groups" | "all";
  group: EvidenceGroup | null;
  currency: string;
  amountCents: number;
  count: number;
  records?: EvidenceContribution[];
  recordRefs?: string[];
  recordsHidden?: number;
}

export type EvidenceSubject = RecordSubject | BalanceSubject | AggregateSubject;

export type FactAspect = "total" | "payer" | "participants" | "share" | "balance" | "aggregate" | "reason" | "detail";

export interface FactSelection {
  subject: string;
  aspect: FactAspect;
  personId?: number;
  direction?: "you_owe" | "owes_you" | "settled";
  hypothetical?: boolean;
}

export interface StoredAnswerFact {
  subjectId: string;
  text: string;
}

export interface ComposedAnswerRecord {
  note: string;
  facts: StoredAnswerFact[];
  hiddenCount: number;
}

export interface LedgerBreakdown {
  version: 2;
  subjects: EvidenceSubject[];
  hiddenCount: number;
  unsupported: string[];
  explanation?: string;
  coverageNote?: string;
  answer?: ComposedAnswerRecord;
  draftAmount?: { amountCents: number; currency: string };
  receiptRead?: boolean;
}

function hashId(prefix: string, identity: string): string {
  let hash = 2166136261;
  for (let index = 0; index < identity.length; index++) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${prefix}${(hash >>> 0).toString(36)}`;
}

export function subjectKey(subject: EvidenceSubject): string {
  if (subject.kind === "record") return `record:${subject.recordKind}:${subject.recordId}`;
  if (subject.kind === "balance") {
    return `balance:${subject.person.id}:${subject.group?.id ?? "outside"}:${subject.currency}:${subject.direction}:${subject.hypothetical ? "what_if" : "current"}`;
  }
  return `aggregate:${subject.measure}:${subject.payer?.id ?? "all"}:${subject.scope}:${subject.group?.id ?? "all"}:${subject.currency}:${subject.amountCents}`;
}

export function person(input: {
  id: number;
  name: string;
  username?: string | null;
  linkable?: boolean;
  sameName?: boolean;
}): EvidencePerson {
  return {
    id: input.id,
    name: input.name,
    ...(input.sameName && input.username ? { username: input.username } : {}),
    ...(input.linkable === false ? { linkable: false } : {}),
  };
}

export function recordSubject(args: {
  recordKind: string;
  recordId: number;
  title: string;
  date: string | null;
  group: EvidenceGroup | null;
  currency: string;
  amountCents: number;
  payer: EvidencePerson | null;
  shares: EvidenceShare[];
  href: string;
  receiptHref: string | null;
  detail?: string;
}): RecordSubject {
  return {
    kind: "record",
    id: hashId("r", `${args.recordKind}:${args.recordId}`),
    recordKind: args.recordKind,
    recordId: args.recordId,
    title: args.title,
    date: args.date,
    group: args.group,
    currency: args.currency,
    amountCents: args.amountCents,
    payer: args.payer,
    shares: args.shares,
    href: args.href,
    receiptHref: args.receiptHref,
    ...(args.detail ? { detail: args.detail } : {}),
  };
}

export function paymentSubject(args: {
  paymentId: number;
  title: string;
  date: string | null;
  group: EvidenceGroup | null;
  currency: string;
  amountCents: number;
  payer: EvidencePerson;
  recipient: EvidencePerson;
  href: string;
}): RecordSubject {
  return recordSubject({
    recordKind: "payment",
    recordId: args.paymentId,
    title: args.title,
    date: args.date,
    group: args.group,
    currency: args.currency,
    amountCents: args.amountCents,
    payer: args.payer,
    shares: [{ person: args.recipient, cents: args.amountCents }],
    href: args.href,
    receiptHref: null,
  });
}

export function balanceSubject(args: {
  person: EvidencePerson;
  scope: "group" | "outside_groups";
  group: EvidenceGroup | null;
  currency: string;
  direction: "you_owe" | "owes_you" | "settled";
  amountCents: number;
  contributing?: EvidenceContribution[];
  recordsTotal?: number;
  nettingDeltaCents?: number;
  driftCents?: number;
  partialCoverage?: boolean;
  simplified?: boolean;
  groupBalancesHref?: string | null;
  hypothetical?: boolean;
}): BalanceSubject {
  const contributing = args.contributing ?? [];
  const hasEffects = contributing.length === 0 || contributing.some((entry) => entry.effectCents !== undefined);
  const reconciledCents = contributing.reduce((sum, entry) => sum + (entry.effectCents ?? 0), 0);
  const recordsTotal = Math.max(contributing.length, args.recordsTotal ?? contributing.length);
  return {
    kind: "balance",
    id: hashId("b", `balance:${args.person.id}:${args.group?.id ?? "outside"}:${args.currency}:${args.hypothetical ? "what_if" : "current"}`),
    person: args.person,
    scope: args.scope,
    group: args.group,
    currency: args.currency,
    direction: args.direction,
    amountCents: args.amountCents,
    contributing: contributing.slice(0, 10),
    contributingRefs: contributing.map((entry) => `${entry.kind}:${entry.recordId}`),
    contributingHidden: Math.max(0, recordsTotal - 10),
    recordsTotal,
    ...(hasEffects ? { reconciledCents } : {}),
    ...(args.nettingDeltaCents !== undefined ? { nettingDeltaCents: args.nettingDeltaCents } : {}),
    ...(args.driftCents !== undefined ? { driftCents: args.driftCents } : {}),
    ...(args.partialCoverage ? { partialCoverage: true } : {}),
    ...(args.simplified ? { simplified: true } : {}),
    groupBalancesHref: args.groupBalancesHref ?? (args.group ? `/groups/${args.group.id}?tab=balances` : null),
    ...(args.hypothetical ? { hypothetical: true } : {}),
  };
}

export function aggregateSubject(args: {
  measure: AggregateMeasure;
  payer: EvidencePerson | null;
  scope: "group" | "across_groups" | "all";
  group: EvidenceGroup | null;
  currency: string;
  amountCents: number;
  count: number;
  records?: EvidenceContribution[];
}): AggregateSubject {
  const records = args.records ?? [];
  return {
    kind: "aggregate",
    id: hashId(
      "a",
      `aggregate:${args.measure}:${args.payer?.id ?? "all"}:${args.scope}:${args.group?.id ?? "all"}:${args.currency}:${args.amountCents}`
    ),
    measure: args.measure,
    payer: args.payer,
    scope: args.scope,
    group: args.group,
    currency: args.currency,
    amountCents: args.amountCents,
    count: args.count,
    records: records.slice(0, 10),
    recordRefs: records.map((entry) => `${entry.kind}:${entry.recordId}`),
    recordsHidden: Math.max(0, records.length - 10),
  };
}

export function dedupeSubjects(subjects: EvidenceSubject[]): EvidenceSubject[] {
  const seen = new Map<string, EvidenceSubject>();
  for (const subject of subjects) {
    const key = subjectKey(subject);
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, subject);
      continue;
    }
    if (existing.kind === "record" && subject.kind === "record" && subject.shares.length > existing.shares.length) {
      seen.set(key, subject);
    }
    if (existing.kind === "balance" && subject.kind === "balance" && subject.contributing.length > existing.contributing.length) {
      seen.set(key, subject);
    }
    if (existing.kind === "aggregate" && subject.kind === "aggregate" &&
      (subject.records?.length ?? 0) > (existing.records?.length ?? 0)) {
      seen.set(key, subject);
    }
  }
  return [...seen.values()];
}

export function duplicateRecordKeys(subjects: EvidenceSubject[]): Set<string> {
  const counts = new Map<string, number>();
  for (const subject of subjects) {
    if (subject.kind !== "record") continue;
    const key = `${subject.title}|${subject.date ?? ""}|${subject.group?.id ?? "none"}|${subject.amountCents}|${subject.currency}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key));
}

export function recordDuplicateKey(subject: RecordSubject): string {
  return `${subject.title}|${subject.date ?? ""}|${subject.group?.id ?? "none"}|${subject.amountCents}|${subject.currency}`;
}

const MAX_SUBJECTS = 6;
const FEW_SUBJECTS = 5;

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function titleInAnswer(answer: string, title: string): boolean {
  const needle = normalized(title);
  if (!needle) return false;
  return ` ${normalized(answer)} `.includes(` ${needle} `);
}

function amountInAnswer(answer: string, amountCents: number, currency: string): boolean {
  return extractMoneyMentions(answer).some((mention) =>
    mention.amountCents === amountCents && (mention.currency === null || mention.currency === currency)
  );
}

function citedRecordIds(answer: string): Set<string> {
  const found = new Set<string>();
  for (const match of answer.matchAll(/\[\[([a-z_]+):(\d+)\]\]/gi)) {
    found.add(`${match[1]}:${Number(match[2])}`);
  }
  return found;
}

function citedSubjectIds(answer: string): Set<string> {
  const found = new Set<string>();
  for (const match of answer.matchAll(/\[\[(?:subject:)?([a-z]\w{1,12})\]\]/gi)) {
    found.add(match[1].toLowerCase());
  }
  return found;
}

function subjectMatchesAnswer(
  subject: EvidenceSubject,
  answer: string,
  recordMarkers: Set<string>,
  subjectMarkers: Set<string>
): boolean {
  if (subjectMarkers.has(subject.id.toLowerCase())) return true;
  if (subject.kind === "record") {
    if (recordMarkers.has(`${subject.recordKind}:${subject.recordId}`)) return true;
    return titleInAnswer(answer, subject.title) || amountInAnswer(answer, subject.amountCents, subject.currency);
  }
  if (subject.kind === "balance") {
    if (amountInAnswer(answer, subject.amountCents, subject.currency)) return true;
    return titleInAnswer(answer, subject.person.name) &&
      extractMoneyMentions(answer).some((mention) => mention.currency === null || mention.currency === subject.currency);
  }
  return amountInAnswer(answer, subject.amountCents, subject.currency) ||
    (subject.payer !== null && titleInAnswer(answer, subject.payer.name) && amountInAnswer(answer, subject.amountCents, subject.currency));
}

export interface BreakdownSelection {
  subjects: EvidenceSubject[];
  hiddenCount: number;
}

export function selectBreakdown(subjects: EvidenceSubject[], answer: string): BreakdownSelection {
  const unique = dedupeSubjects(subjects);
  if (unique.length === 0) return { subjects: [], hiddenCount: 0 };
  const recordMarkers = citedRecordIds(answer);
  const subjectMarkers = citedSubjectIds(answer);
  const cited = unique.filter((subject) => subjectMatchesAnswer(subject, answer, recordMarkers, subjectMarkers));
  let chosen: EvidenceSubject[];
  if (unique.length <= FEW_SUBJECTS) {
    chosen = unique;
  } else {
    chosen = cited;
  }
  const capped = chosen.slice(0, MAX_SUBJECTS);
  return { subjects: capped, hiddenCount: Math.max(0, unique.length - capped.length) };
}

const NON_FINANCIAL_KINDS = new Set([
  "comment", "message", "receipt", "activity", "notification", "nudge", "friend_request", "unit", "group", "person",
]);

export function isNonFinancialRecord(subject: EvidenceSubject): boolean {
  return subject.kind === "record" && NON_FINANCIAL_KINDS.has(subject.recordKind);
}

export function subjectFactText(subject: EvidenceSubject): string {
  if (subject.kind === "record") {
    if (isNonFinancialRecord(subject)) {
      return subject.detail || subject.title;
    }
    const amount = fmtMoney(subject.amountCents, subject.currency);
    if (subject.recordKind === "payment") {
      const recipient = subject.shares[0]?.person;
      return `${subject.payer?.name ?? "Someone"} paid ${recipient?.name ?? "someone"} ${amount}${subject.date ? ` on ${monthDay(subject.date)}` : ""}${subject.group ? ` in ${subject.group.name}` : ""}`;
    }
    const detail = [subject.date ? monthDay(subject.date) : "", subject.group?.name ?? ""].filter(Boolean).join(", ");
    const base = subject.payer
      ? `${subject.title}, ${amount}, paid by ${subject.payer.name}`
      : `${subject.title}, ${amount}`;
    return detail ? `${base} · ${detail}` : base;
  }
  if (subject.kind === "balance") {
    const amount = fmtMoney(subject.amountCents, subject.currency);
    const where = subject.scope === "outside_groups" ? " outside groups" : subject.group ? ` in ${subject.group.name}` : "";
    if (subject.hypothetical) {
      const conditional = subject.direction === "you_owe"
        ? `you would owe ${subject.person.name}`
        : subject.direction === "settled"
          ? `you and ${subject.person.name} would be settled`
          : `${subject.person.name} would owe you`;
      return `What-if: ${conditional} ${amount}${where} · not in your ledger`;
    }
    const fact = subject.direction === "you_owe"
      ? `You owe ${subject.person.name} ${amount}${where}`
      : subject.direction === "settled"
        ? `You and ${subject.person.name} are settled${where}`
        : `${subject.person.name} owes you ${amount}${where}`;
    return fact;
  }
  const amount = fmtMoney(subject.amountCents, subject.currency);
  const scope = subject.group ? ` in ${subject.group.name}` : "";
  const count = ` across ${subject.count} record${subject.count === 1 ? "" : "s"}`;
  if (subject.measure === "paid_by") {
    return `Paid by ${subject.payer?.name ?? "someone"}: ${amount}${scope}${count}`;
  }
  if (subject.measure === "your_share") return `Your share: ${amount}${scope}${count}`;
  if (subject.measure === "you_owe_total") return `You owe in total: ${amount}`;
  if (subject.measure === "owed_to_you_total") return `Owed to you in total: ${amount}`;
  if (subject.measure === "what_if") return `What-if: ${amount}${scope} · not in your ledger`;
  return `Total spend: ${amount}${scope}${count}`;
}

function fallbackFactText(subject: EvidenceSubject, viewerId?: number, distinguish = false): string {
  const text = distinguish && subject.kind === "record"
    ? `${subjectFactText(subject).replace(/\.$/, "")} (record ${subject.recordId})`
    : subjectFactText(subject);
  if (subject.kind !== "record" || subject.recordKind === "payment" || isNonFinancialRecord(subject) || viewerId === undefined) return text;
  const share = subject.shares.find((entry) => entry.person.id === viewerId);
  return share ? `${text}; your share ${fmtMoney(share.cents, subject.currency)}` : text;
}

function monthDay(date: string | null | undefined): string {
  if (!date) return "";
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][parsed.getUTCMonth()]} ${parsed.getUTCDate()}`;
}

function recordPlace(record: RecordSubject): string {
  const date = monthDay(record.date);
  const parts = [date, record.group?.name ?? ""].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(", ")})` : "";
}

function movement(effectCents: number | undefined, personName: string, currency: string, direction: "you_owe" | "owes_you" | "settled"): string {
  if (effectCents === undefined || effectCents === 0) {
    return direction === "owes_you" ? `does not change what ${personName} owes you` : `does not change what you owe ${personName}`;
  }
  if (direction === "owes_you") {
    return effectCents < 0
      ? `adds ${fmtMoney(-effectCents, currency)} to what ${personName} owes you`
      : `reduces what ${personName} owes you by ${fmtMoney(effectCents, currency)}`;
  }
  return effectCents > 0
    ? `adds ${fmtMoney(effectCents, currency)} to what you owe ${personName}`
    : `reduces what you owe ${personName} by ${fmtMoney(-effectCents, currency)}`;
}

function contributionSentence(
  entry: EvidenceContribution,
  personName: string,
  viewerId: number,
  counterpartyId: number,
  direction: "you_owe" | "owes_you" | "settled"
): string {
  const amount = fmtMoney(entry.amountCents, entry.currency);
  const date = monthDay(entry.date);
  const when = date ? `, ${date}` : "";
  if (entry.amountCents < 0) {
    const positive = fmtMoney(-entry.amountCents, entry.currency);
    const part = entry.viewerShareCents !== undefined
      ? `, your part ${fmtMoney(Math.abs(entry.viewerShareCents), entry.currency)}`
      : "";
    return `${entry.title}${when}: refund of ${positive} to ${personName}${part}, ${movement(entry.effectCents, personName, entry.currency, direction)}`;
  }
  if (entry.kind === "expense") {
    const yourShare = fmtMoney(entry.viewerShareCents ?? 0, entry.currency);
    const theirShare = fmtMoney(entry.counterpartyShareCents ?? 0, entry.currency);
    if (entry.payerId !== undefined && entry.payerId !== null) {
      if (entry.payerId === viewerId) {
        return `${entry.title}${when}: you paid ${amount}, ${personName}'s share ${theirShare}, ${movement(entry.effectCents, personName, entry.currency, direction)}`;
      }
      if (entry.payerId === counterpartyId) {
        return `${entry.title}${when}: ${personName} paid ${amount}, your share ${yourShare}, ${movement(entry.effectCents, personName, entry.currency, direction)}`;
      }
    }
  }
  if (entry.kind === "payment") {
    if (entry.payerId !== undefined && entry.payerId !== null) {
      return entry.payerId === viewerId
        ? `Payment${when}: you paid ${personName} ${amount}, ${movement(entry.effectCents, personName, entry.currency, direction)}`
        : `Payment${when}: ${personName} paid you ${amount}, ${movement(entry.effectCents, personName, entry.currency, direction)}`;
    }
  }
  if (entry.kind === "adjustment") {
    return `${entry.title}${when}: ${movement(entry.effectCents, personName, entry.currency, direction)}`;
  }
  return `${entry.title}${when}: ${amount}`;
}

function signedBalanceCents(subject: BalanceSubject): number {
  if (subject.direction === "you_owe") return subject.amountCents;
  if (subject.direction === "owes_you") return -subject.amountCents;
  return 0;
}

function balanceReconciliation(subject: BalanceSubject): string {
  const personName = subject.person.name;
  const total = signedBalanceCents(subject);
  const hasSavedEffects = subject.reconciledCents !== undefined && subject.contributing.every((entry) => entry.effectCents !== undefined);
  if (!hasSavedEffects && subject.contributing.length > 0) {
    return `The per-record effects were not saved for this earlier answer, so they are unavailable and cannot be reconciled to the ${fmtMoney(Math.abs(total), subject.currency)} balance with ${personName}.`;
  }
  const shown = subject.reconciledCents ?? subject.contributing.reduce((sum, entry) => sum + (entry.effectCents ?? 0), 0);
  const hidden = subject.contributingHidden ?? 0;
  const remainder = total - shown;
  const issues: string[] = [];
  if (hidden > 0) {
    issues.push(`showing ${subject.contributing.length} of ${subject.recordsTotal ?? subject.contributing.length + hidden} contributing records, ${hidden} left out`);
  }
  if (subject.partialCoverage) issues.push("the ledger listing was truncated");
  if (subject.simplified || (subject.nettingDeltaCents ?? 0) !== 0) {
    const netted = fmtMoney(Math.abs(subject.nettingDeltaCents ?? 0), subject.currency);
    issues.push(`the balance is simplified across the group and ${netted} comes from netting`);
  }
  if ((subject.driftCents ?? 0) !== 0) {
    issues.push(`a ${fmtMoney(Math.abs(subject.driftCents ?? 0), subject.currency)} rounding drift is not in these records`);
  }
  if (remainder !== 0) {
    issues.push(`the shown records account for ${fmtMoney(Math.abs(shown), subject.currency)} and ${fmtMoney(Math.abs(remainder), subject.currency)} remains unreconciled`);
  }
  if (issues.length === 0) {
    if (total < 0) return `These records add up to the ${fmtMoney(-total, subject.currency)} ${personName} owes you.`;
    if (total > 0) return `These records add up to the ${fmtMoney(total, subject.currency)} you owe ${personName}.`;
    return `These records add up to a settled balance with ${personName}.`;
  }
  return `These records are not a complete explanation: ${issues.join("; ")}.`;
}

export function renderFactAspect(subject: EvidenceSubject, item: FactSelection, viewerId: number): string {
  if (subject.kind === "record") {
    if (isNonFinancialRecord(subject)) {
      if (item.aspect !== "detail") throw new Error("A nonfinancial record supports only its detail.");
      if (!subject.detail) throw new Error("This record has no readable detail.");
      return subject.detail;
    }
    if (item.aspect === "detail") {
      if (!subject.detail) throw new Error("This record has no readable detail.");
      return subject.detail;
    }
    const amount = fmtMoney(subject.amountCents, subject.currency);
    if (subject.recordKind === "payment") {
      if (item.aspect !== "total" && item.aspect !== "payer") {
        throw new Error("A payment supports only its total and payer.");
      }
      if (item.aspect === "payer") {
        if (item.personId === undefined) throw new Error("A payer claim must name the payer.");
        if (item.personId !== subject.payer?.id) throw new Error("That payer does not match the payment.");
      }
      const recipient = subject.shares[0]?.person;
      return `${subject.payer?.name ?? "Someone"} paid ${recipient?.name ?? "someone"} ${amount}${subject.date ? ` on ${monthDay(subject.date)}` : ""}${subject.group ? ` in ${subject.group.name}` : ""}.`;
    }
    if (item.aspect === "payer") {
      if (!subject.payer) throw new Error("This record has no payer.");
      if (item.personId === undefined) throw new Error("A payer claim must name the payer.");
      if (item.personId !== subject.payer.id) throw new Error("That payer does not match the record.");
      return `${subject.payer.name} paid ${amount} for ${subject.title}${recordPlace(subject)}.`;
    }
    if (item.aspect === "participants") {
      if (subject.shares.length === 0) throw new Error("This record has no participant shares.");
      const shares = subject.shares.map((share) => `${share.person.name} ${fmtMoney(share.cents, subject.currency)}`).join(", ");
      return `${subject.title}${recordPlace(subject)} was ${amount}: ${shares}.`;
    }
    if (item.aspect === "share") {
      if (item.personId === undefined) throw new Error("A share claim must name the person.");
      const personId = item.personId;
      const share = subject.shares.find((entry) => entry.person.id === personId);
      if (!share) throw new Error("That person has no share in this record.");
      const who = personId === viewerId ? "Your" : `${share.person.name}'s`;
      return `${who} share of ${subject.title}${recordPlace(subject)} was ${fmtMoney(share.cents, subject.currency)} of ${amount}${subject.payer ? `, paid by ${subject.payer.name}` : ""}.`;
    }
    if (item.aspect === "total" || item.aspect === "aggregate") {
      return `${subject.title}${recordPlace(subject)} was ${amount}${subject.payer ? `, paid by ${subject.payer.name}` : ""}.`;
    }
    throw new Error("A record does not support that aspect.");
  }
  if (subject.kind === "balance") {
    if (item.aspect === "reason") {
      if (subject.contributing.length === 0) throw new Error("This balance has no supporting records.");
      return [
        ...subject.contributing.map((entry) => `${contributionSentence(entry, subject.person.name, viewerId, subject.person.id, subject.direction)}.`),
        balanceReconciliation(subject),
      ].join("\n");
    }
    if (item.aspect !== "balance") throw new Error("A balance supports only the balance and its reason.");
    if (item.personId === undefined) throw new Error("A balance claim must name the person.");
    if (item.direction === undefined) throw new Error("A balance claim must state the direction.");
    if (item.hypothetical === undefined) throw new Error("A balance claim must state current or what-if.");
    if (item.personId !== subject.person.id) {
      throw new Error("That balance belongs to a different person.");
    }
    if (item.direction !== subject.direction) {
      throw new Error("That direction does not match the balance.");
    }
    if (item.hypothetical !== (subject.hypothetical === true)) {
      throw new Error("That current or what-if state does not match the balance.");
    }
    return `${subjectFactText(subject)}.`;
  }
  if (item.aspect === "reason") {
    const records = subject.records ?? [];
    if (records.length === 0) throw new Error("This total has no supporting records.");
    return records.map((entry) => `${contributionSentence(entry, subject.payer?.name ?? "that person", 0, 0, "you_owe")}.`).join("\n");
  }
  if (item.aspect !== "aggregate" && item.aspect !== "total") throw new Error("A total supports only the total and its reason.");
  if (subject.measure === "paid_by") {
    if (item.personId === undefined) throw new Error("A paid-by total must name the payer.");
    if (subject.payer?.id !== item.personId) throw new Error("That payer does not match the total.");
  }
  return `${subjectFactText(subject)}.`;
}

export function renderStoredAnswer(answer: ComposedAnswerRecord, visibleSubjectIds?: Set<string>): string {
  const facts = answer.facts.filter((fact) => !visibleSubjectIds || visibleSubjectIds.has(fact.subjectId));
  const hidden = answer.hiddenCount + Math.max(0, answer.facts.length - facts.length);
  const parts: string[] = [];
  if (answer.note.trim()) parts.push(answer.note.trim());
  if (facts.length > 0) parts.push(facts.map((fact) => fact.text).join("\n"));
  if (hidden > 0) parts.push(`${hidden} fact${hidden === 1 ? "" : "s"} hidden.`);
  return parts.join("\n\n");
}

export function citedSubjects(answer: string, subjects: EvidenceSubject[]): EvidenceSubject[] {
  const subjectIds = citedSubjectIds(answer);
  const recordIds = citedRecordIds(answer);
  return dedupeSubjects(subjects).filter((subject) =>
    subjectIds.has(subject.id.toLowerCase()) ||
    (subject.kind === "record" && recordIds.has(`${subject.recordKind}:${subject.recordId}`))
  );
}

export interface AnswerSubjectSelection extends BreakdownSelection {
  cited: boolean;
}

export function answerSubjectSelection(subjects: EvidenceSubject[], answer: string): AnswerSubjectSelection {
  const cited = citedSubjects(answer, subjects);
  if (cited.length > 0) return { subjects: cited, hiddenCount: 0, cited: true };
  return { ...selectBreakdown(subjects, answer), cited: false };
}

const FACT_MARKER = /\[\[((?:[a-z_]+:\d+)|(?:(?:subject:)?[a-z]\w{1,12}))\]\]/gi;

function stripMarkerTokens(text: string): string {
  return text.replace(FACT_MARKER, "");
}

export function withoutFactMarkers(text: string): string {
  return stripMarkerTokens(text).replace(/\s{2,}/g, " ").trim();
}

function splitTextSegments(line: string): { prefix: string; segments: string[] } {
  const prefix = /^(\s*(?:[-*+]|\d+[.)])\s+|#{1,6}\s+)?/.exec(line)?.[0] ?? "";
  const content = line.slice(prefix.length);
  return { prefix, segments: content.split(/(?<=[.!?])\s+/) };
}

export function nonMoneyText(
  text: string,
  allowedAmounts: { amountCents: number; currency: string }[] = [],
  keepMarkers = false
): { text: string; removed: boolean } {
  let removed = false;
  const lines: string[] = [];
  for (const line of (keepMarkers ? text : stripMarkerTokens(text)).split("\n")) {
    if (!line.trim()) continue;
    const { prefix, segments } = splitTextSegments(line);
    const kept = segments
      .map((segment) => segment.trim())
      .filter((segment) => {
        const mentions = extractMoneyMentions(segment);
        if (mentions.length === 0) return true;
        const allowed = mentions.every((mention) =>
          allowedAmounts.some((entry) => entry.amountCents === mention.amountCents && entry.currency === mention.currency)
        );
        if (allowed) return true;
        removed = true;
        return false;
      });
    if (kept.length > 0) lines.push(`${prefix}${kept.join(" ")}`.trim());
  }
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), removed };
}

const RECEIPT_LEDGER_CLAIM =
  /\b(?:you owe|owes you|owe you|balance\s+(?:is|was|of)|saved\s+(?:expense|expenses|record|records)|recorded in the ledger|ledger\s+(?:balance|total|record|records)|total spend)\b/i;

const FREE_DEBT_DIRECTION_CLAIM =
  /\b(?:you\s+owe|owes\s+you|owe\s+you|owed\s+to\s+you|owe\s+nobody|nobody\s+owes\s+you|all\s+settled|settled\s+up)\b/i;

export const UNSEEN_LEDGER_NOTE = "The amount was not shown because it was not read from the ledger.";

export function sanitizeAnswerNote(text: string, stripDebtClaims: boolean): string {
  const safe = nonMoneyText(text).text;
  if (!safe || !stripDebtClaims) return safe;
  const lines: string[] = [];
  for (const rawLine of safe.split("\n")) {
    if (!rawLine.trim()) continue;
    const { prefix, segments } = splitTextSegments(rawLine);
    const kept = segments
      .map((segment) => segment.trim())
      .filter((segment) => segment && !FREE_DEBT_DIRECTION_CLAIM.test(segment));
    if (kept.length > 0) lines.push(`${prefix}${kept.join(" ")}`.trim());
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function printedReceiptText(
  text: string,
  dropMarkerLines = false
): { text: string; removedLedgerClaim: boolean } {
  const marker = new RegExp(FACT_MARKER.source, "i");
  let removedLedgerClaim = false;
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (!rawLine.trim()) continue;
    if (dropMarkerLines && marker.test(rawLine)) continue;
    const line = stripMarkerTokens(rawLine);
    const { prefix, segments } = splitTextSegments(line);
    const kept = segments
      .map((segment) => segment.trim())
      .filter((segment) => {
        if (!segment) return false;
        if (extractMoneyMentions(segment).length > 0 && RECEIPT_LEDGER_CLAIM.test(segment)) {
          removedLedgerClaim = true;
          return false;
        }
        return true;
      });
    if (kept.length > 0) lines.push(`${prefix}${kept.join(" ")}`.trim());
  }
  return { text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim(), removedLedgerClaim };
}

export function subjectAnswerFacts(subjects: EvidenceSubject[], viewerId?: number): StoredAnswerFact[] {
  const unique = dedupeSubjects(subjects);
  const duplicates = duplicateRecordKeys(unique);
  return unique.map((subject) => ({
    subjectId: subject.id,
    text: fallbackFactText(
      subject,
      viewerId,
      subject.kind === "record" && duplicates.has(recordDuplicateKey(subject))
    ),
  }));
}

export function composeFactAnswer(
  modelText: string,
  subjects: EvidenceSubject[],
  userMessage = "",
  typedAmounts: { amountCents: number; currency: string }[] = [],
  viewerId?: number,
  receiptRead = false
): { body: string; removedMoney: boolean; explanation: string } {
  if (receiptRead && subjects.length === 0) {
    const receipt = printedReceiptText(modelText);
    const body = receipt.removedLedgerClaim
      ? [receipt.text, UNSEEN_LEDGER_NOTE].filter(Boolean).join("\n\n")
      : receipt.text;
    return { body, removedMoney: false, explanation: body };
  }
  if (subjects.length === 0 && modelText.includes("?")) {
    const asked = extractMoneyMentions(modelText);
    const spoken = extractMoneyMentions(userMessage);
    const bareSpoken = new Set<number>();
    for (const match of userMessage.matchAll(/\b(\d+(?:\.\d{1,2})?)\b/g)) {
      const value = Number(match[1]);
      if (Number.isFinite(value)) bareSpoken.add(Math.round(value * 100));
    }
    if (asked.length > 0 && asked.every((mention) =>
      spoken.some((entry) => entry.amountCents === mention.amountCents && entry.currency === mention.currency) ||
      bareSpoken.has(mention.amountCents)
    )) {
      const body = stripMarkerTokens(modelText).trim();
      return { body, removedMoney: false, explanation: body };
    }
  }
  if (new RegExp(FACT_MARKER.source, "i").test(modelText)) {
    const unique = dedupeSubjects(subjects);
    const duplicates = duplicateRecordKeys(unique);
    const facts = unique.map((subject) =>
      fallbackFactText(subject, viewerId, subject.kind === "record" && duplicates.has(recordDuplicateKey(subject)))
    );
    if (receiptRead) {
      const receipt = printedReceiptText(modelText, true);
      return {
        body: [facts.join("\n"), receipt.text].filter(Boolean).join("\n\n"),
        removedMoney: false,
        explanation: receipt.text,
      };
    }
    if (facts.length === 0) {
      const safe = nonMoneyText(stripMarkerTokens(modelText), typedAmounts);
      return { body: safe.text, removedMoney: safe.removed, explanation: "" };
    }
    return {
      body: facts.join("\n"),
      removedMoney: true,
      explanation: "",
    };
  }
  if (subjects.length > 0) {
    const unique = dedupeSubjects(subjects);
    const duplicates = duplicateRecordKeys(unique);
    const facts = unique.map((subject) =>
      fallbackFactText(
        subject,
        viewerId,
        subject.kind === "record" && duplicates.has(recordDuplicateKey(subject))
      )
    );
    if (receiptRead) {
      const receipt = printedReceiptText(modelText, true);
      return {
        body: [facts.join("\n"), receipt.text].filter(Boolean).join("\n\n"),
        removedMoney: false,
        explanation: receipt.text,
      };
    }
    return {
      body: facts.join("\n"),
      removedMoney: true,
      explanation: "",
    };
  }
  const ordered = dedupeSubjects(subjects);
  const factById = new Map<string, { subject: EvidenceSubject; text: string }>();
  for (const subject of ordered) {
    const text = subjectFactText(subject);
    factById.set(subject.id.toLowerCase(), { subject, text });
    if (subject.kind === "record") factById.set(`${subject.recordKind}:${subject.recordId}`, { subject, text });
  }
  const placeholders: string[] = [];
  const placeholderSubjects: EvidenceSubject[] = [];
  const marked = modelText.replace(FACT_MARKER, (marker, rawRef: string) => {
    const found = factById.get(String(rawRef).toLowerCase());
    if (!found) return "";
    const index = placeholders.length;
    placeholders.push(found.text);
    placeholderSubjects.push(found.subject);
    return `\u0001F${index}\u0001`;
  });
  const safe = nonMoneyText(marked, typedAmounts);
  const usedPlaceholders = new Set<number>();
  const withFacts = safe.text.replace(/\u0001F(\d+)\u0001/g, (token, rawIndex: string, offset: number) => {
    const index = Number(rawIndex);
    const text = placeholders[index] ?? "";
    usedPlaceholders.add(index);
    return insertFact(text, safe.text, offset);
  });
  const placedKeys = new Set([...usedPlaceholders].map((index) => subjectKey(placeholderSubjects[index])));
  const parts: string[] = [];
  const placedFacts = withFacts.trim();
  const uncited = ordered.filter((subject) => !placedKeys.has(subjectKey(subject)));
  if (placedFacts) parts.push(placedFacts);
  if (uncited.length > 0) parts.push(uncited.map((subject) => fallbackFactText(subject, viewerId)).join("\n"));
  if (usedPlaceholders.size > 0 || uncited.length > 0) parts.push("Amounts are shown from your ledger.");
  else if (safe.removed) parts.push("The amount was not shown because it was not read from the ledger.");
  const explanation = nonMoneyText(modelText, typedAmounts, true).text;
  return {
    body: parts.join("\n\n"),
    removedMoney: safe.removed,
    explanation,
  };
}

function insertFact(fact: string, text: string, offset: number): string {
  const after = text.slice(offset).replace(/\u0001F\d+\u0001/g, "");
  const before = text.slice(0, offset);
  const next = after.trimStart().charAt(0);
  const sentenceStart = /(?:^|[.!?]\s+|\n)\s*$/.test(before);
  const literal = sentenceStart ? fact : fact.replace(/^What-if:/, "what-if:").replace(/^You /, "you ");
  if (!next || /[.,;:!?]/.test(next)) return literal;
  if (sentenceStart) return /^[A-Z0-9$€£¥₹]/.test(after.trimStart()) ? `${literal}.` : `${literal},`;
  return literal;
}

function recordRef(subject: RecordSubject): { ref: string; kind: string; recordId: number; groupId: number | null } {
  return { ref: `${subject.recordKind}:${subject.recordId}`, kind: subject.recordKind, recordId: subject.recordId, groupId: subject.group?.id ?? null };
}

export function subjectRefs(subjects: EvidenceSubject[]): {
  ref: string;
  kind: string;
  label: string;
  href: string;
  recordId: number | null;
  groupId: number | null;
}[] {
  const out: { ref: string; kind: string; label: string; href: string; recordId: number | null; groupId: number | null }[] = [];
  for (const subject of subjects) {
    if (subject.kind === "record") {
      const base = recordRef(subject);
      out.push({ ...base, label: subject.title, href: subject.href });
      for (const person of [
        ...(subject.payer ? [subject.payer] : []),
        ...subject.shares.map((share) => share.person),
      ]) {
        out.push({
          ref: `person:${person.id}`,
          kind: "person",
          label: person.name,
          href: `/people/${person.id}`,
          recordId: person.id,
          groupId: null,
        });
      }
    } else if (subject.kind === "balance") {
      if (subject.group) {
        out.push({
          ref: `group:${subject.group.id}`,
          kind: "group",
          label: subject.group.name,
          href: `/groups/${subject.group.id}?tab=balances`,
          recordId: subject.group.id,
          groupId: subject.group.id,
        });
      }
      out.push({
        ref: `person:${subject.person.id}`,
        kind: "person",
        label: subject.person.name,
        href: `/people/${subject.person.id}`,
        recordId: subject.person.id,
        groupId: null,
      });
      for (const entry of subject.contributing) {
        out.push({
          ref: `${entry.kind}:${entry.recordId}`,
          kind: entry.kind,
          label: entry.title,
          href: entry.href,
          recordId: entry.recordId,
          groupId: subject.group?.id ?? null,
        });
      }
      for (const ref of subject.contributingRefs ?? []) {
        if (subject.contributing.some((entry) => `${entry.kind}:${entry.recordId}` === ref)) continue;
        const [kind, rawId] = ref.split(":");
        if (!kind || !rawId) continue;
        out.push({ ref, kind, label: "", href: "", recordId: Number(rawId), groupId: subject.group?.id ?? null });
      }
    } else if (subject.kind === "aggregate") {
      if (subject.group) {
        out.push({
          ref: `group:${subject.group.id}`,
          kind: "group",
          label: subject.group.name,
          href: `/groups/${subject.group.id}?tab=balances`,
          recordId: subject.group.id,
          groupId: subject.group.id,
        });
      }
      for (const entry of subject.records ?? []) {
        out.push({
          ref: `${entry.kind}:${entry.recordId}`,
          kind: entry.kind,
          label: entry.title,
          href: entry.href,
          recordId: entry.recordId,
          groupId: subject.group?.id ?? null,
        });
      }
      for (const ref of subject.recordRefs ?? []) {
        if ((subject.records ?? []).some((entry) => `${entry.kind}:${entry.recordId}` === ref)) continue;
        const [kind, rawId] = ref.split(":");
        if (!kind || !rawId) continue;
        out.push({ ref, kind, label: "", href: "", recordId: Number(rawId), groupId: subject.group?.id ?? null });
      }
    }
  }
  return out;
}

function recordAccessible(subject: RecordSubject, accessible: Set<string>): boolean {
  return accessible.has(`${subject.recordKind}:${subject.recordId}`);
}

function contributionAccessible(entry: EvidenceContribution, accessible: Set<string>): boolean {
  return accessible.has(`${entry.kind}:${entry.recordId}`);
}

export function filterSubjectsForAccess(
  subjects: EvidenceSubject[],
  accessible: Set<string>,
  peopleAccessible: Set<string> = accessible
): EvidenceSubject[] {
  const out: EvidenceSubject[] = [];
  for (const subject of subjects) {
    if (subject.kind === "record") {
      if (recordAccessible(subject, accessible)) {
        const asVisiblePerson = (person: EvidencePerson): EvidencePerson => ({
          ...person,
          ...(peopleAccessible.has(`person:${person.id}`) ? {} : { linkable: false }),
        });
        out.push({
          ...subject,
          payer: subject.payer ? asVisiblePerson(subject.payer) : null,
          shares: subject.shares.map((share) => ({ ...share, person: asVisiblePerson(share.person) })),
        });
      }
      continue;
    }
    if (subject.kind === "balance") {
      const personLinkable = peopleAccessible.has(`person:${subject.person.id}`);
      const groupAccessible = subject.group ? accessible.has(`group:${subject.group.id}`) : false;
      if (subject.group && !groupAccessible) continue;
      if ((subject.contributingRefs ?? []).some((ref) => !accessible.has(ref))) continue;
      out.push({
        ...subject,
        person: { ...subject.person, ...(personLinkable ? {} : { linkable: false }) },
        group: subject.group,
        groupBalancesHref: groupAccessible ? subject.groupBalancesHref : null,
        contributing: subject.contributing.filter((entry) => contributionAccessible(entry, accessible)),
        contributingRefs: (subject.contributingRefs ?? []).filter((ref) => accessible.has(ref)),
      });
      continue;
    }
    if (subject.group && !accessible.has(`group:${subject.group.id}`)) continue;
    if ((subject.recordRefs ?? []).some((ref) => !accessible.has(ref))) continue;
    const groupAccessible = subject.group ? accessible.has(`group:${subject.group.id}`) : false;
    const payerLinkable = subject.payer ? peopleAccessible.has(`person:${subject.payer.id}`) : false;
    out.push({
      ...subject,
      group: groupAccessible ? subject.group : null,
      payer: subject.payer && payerLinkable ? subject.payer : subject.payer ? { ...subject.payer, linkable: false } : null,
      records: (subject.records ?? []).filter((entry) => contributionAccessible(entry, accessible)),
      recordRefs: (subject.recordRefs ?? []).filter((ref) => accessible.has(ref)),
    });
  }
  return out;
}

export function subjectMarkerMap(subjects: EvidenceSubject[]): Map<string, RecordSubject> {
  const map = new Map<string, RecordSubject>();
  for (const subject of subjects) {
    if (subject.kind !== "record") continue;
    map.set(subject.id.toLowerCase(), subject);
    map.set(`${subject.recordKind}:${subject.recordId}`, subject);
  }
  return map;
}

export function storedSubjects(value: unknown): EvidenceSubject[] {
  if (!Array.isArray(value)) return [];
  const out: EvidenceSubject[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    if (raw.kind === "record" && typeof raw.id === "string" && typeof raw.title === "string") {
      out.push({
        kind: "record",
        id: raw.id,
        recordKind: typeof raw.recordKind === "string" ? raw.recordKind : "expense",
        recordId: Number(raw.recordId),
        title: raw.title,
        date: typeof raw.date === "string" ? raw.date : null,
        group: raw.group && typeof raw.group === "object"
          ? { id: Number((raw.group as Record<string, unknown>).id), name: String((raw.group as Record<string, unknown>).name) }
          : null,
        currency: String(raw.currency ?? ""),
        amountCents: Number(raw.amountCents ?? 0),
        payer: parsePerson(raw.payer),
        shares: Array.isArray(raw.shares)
          ? raw.shares.map((share) => {
            const item = share as Record<string, unknown>;
            return { person: parsePerson(item.person)!, cents: Number(item.cents ?? 0) };
          }).filter((share) => share.person !== null)
          : [],
        href: String(raw.href ?? ""),
        receiptHref: typeof raw.receiptHref === "string" ? raw.receiptHref : null,
        ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
      });
      continue;
    }
    if (raw.kind === "balance" && typeof raw.id === "string") {
      out.push({
        kind: "balance",
        id: raw.id,
        person: parsePerson(raw.person) ?? { id: 0, name: "Unknown" },
        scope: raw.scope === "outside_groups" ? "outside_groups" : "group",
        group: raw.group && typeof raw.group === "object"
          ? { id: Number((raw.group as Record<string, unknown>).id), name: String((raw.group as Record<string, unknown>).name) }
          : null,
        currency: String(raw.currency ?? ""),
        direction: raw.direction === "you_owe" ? "you_owe" : raw.direction === "settled" ? "settled" : "owes_you",
        amountCents: Number(raw.amountCents ?? 0),
        contributing: Array.isArray(raw.contributing)
          ? raw.contributing.map((item) => {
            const entry = item as Record<string, unknown>;
            return {
              kind: String(entry.kind ?? "payment"),
              recordId: Number(entry.recordId ?? 0),
              title: String(entry.title ?? ""),
              href: String(entry.href ?? ""),
              amountCents: Number(entry.amountCents ?? 0),
              currency: String(entry.currency ?? ""),
              date: typeof entry.date === "string" ? entry.date : null,
              payer: parsePerson(entry.payer),
              payerId: entry.payerId === null || entry.payerId === undefined ? null : Number(entry.payerId),
              recipientId: entry.recipientId === null || entry.recipientId === undefined ? null : Number(entry.recipientId),
              viewerShareCents: entry.viewerShareCents === undefined ? undefined : Number(entry.viewerShareCents),
              counterpartyShareCents: entry.counterpartyShareCents === undefined ? undefined : Number(entry.counterpartyShareCents),
              effectCents: entry.effectCents === undefined ? undefined : Number(entry.effectCents),
            };
          })
          : [],
        contributingRefs: Array.isArray(raw.contributingRefs)
          ? raw.contributingRefs.filter((item): item is string => typeof item === "string")
          : [],
        contributingHidden: Number(raw.contributingHidden ?? 0),
        recordsTotal: Number(raw.recordsTotal ?? 0),
        ...(typeof raw.reconciledCents === "number" || typeof raw.reconciledCents === "string"
          ? { reconciledCents: Number(raw.reconciledCents) }
          : {}),
        ...(raw.nettingDeltaCents !== undefined ? { nettingDeltaCents: Number(raw.nettingDeltaCents) } : {}),
        ...(raw.driftCents !== undefined ? { driftCents: Number(raw.driftCents) } : {}),
        ...(raw.partialCoverage === true ? { partialCoverage: true } : {}),
        ...(raw.simplified === true ? { simplified: true } : {}),
        groupBalancesHref: typeof raw.groupBalancesHref === "string" ? raw.groupBalancesHref : null,
        ...(raw.hypothetical === true ? { hypothetical: true } : {}),
      });
      continue;
    }
    if (raw.kind === "aggregate" && typeof raw.id === "string") {
      const measures: AggregateMeasure[] = ["total_spend", "your_share", "paid_by", "you_owe_total", "owed_to_you_total", "what_if"];
      const measure = measures.includes(raw.measure as AggregateMeasure) ? raw.measure as AggregateMeasure : "total_spend";
      out.push({
        kind: "aggregate",
        id: raw.id,
        measure,
        payer: parsePerson(raw.payer),
        scope: raw.scope === "group" ? "group" : raw.scope === "across_groups" ? "across_groups" : "all",
        group: raw.group && typeof raw.group === "object"
          ? { id: Number((raw.group as Record<string, unknown>).id), name: String((raw.group as Record<string, unknown>).name) }
          : null,
        currency: String(raw.currency ?? ""),
        amountCents: Number(raw.amountCents ?? 0),
        count: Number(raw.count ?? 0),
        records: Array.isArray(raw.records)
          ? raw.records.map((item) => {
            const entry = item as Record<string, unknown>;
            return {
              kind: String(entry.kind ?? "expense"),
              recordId: Number(entry.recordId ?? 0),
              title: String(entry.title ?? ""),
              href: String(entry.href ?? ""),
              amountCents: Number(entry.amountCents ?? 0),
              currency: String(entry.currency ?? ""),
              date: typeof entry.date === "string" ? entry.date : null,
              payer: parsePerson(entry.payer),
              payerId: entry.payerId === null || entry.payerId === undefined ? null : Number(entry.payerId),
              recipientId: entry.recipientId === null || entry.recipientId === undefined ? null : Number(entry.recipientId),
              viewerShareCents: entry.viewerShareCents === undefined ? undefined : Number(entry.viewerShareCents),
              counterpartyShareCents: entry.counterpartyShareCents === undefined ? undefined : Number(entry.counterpartyShareCents),
              effectCents: entry.effectCents === undefined ? undefined : Number(entry.effectCents),
            };
          })
          : [],
        recordRefs: Array.isArray(raw.recordRefs)
          ? raw.recordRefs.filter((item): item is string => typeof item === "string")
          : [],
        recordsHidden: Number(raw.recordsHidden ?? 0),
      });
    }
  }
  return out;
}

function parsePerson(value: unknown): EvidencePerson | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = Number(raw.id);
  if (!Number.isFinite(id) || typeof raw.name !== "string") return null;
  return {
    id,
    name: raw.name,
    ...(typeof raw.username === "string" ? { username: raw.username } : {}),
    ...(raw.linkable === false ? { linkable: false } : {}),
  };
}

export function storedBreakdown(raw: Record<string, unknown>): LedgerBreakdown | null {
  if (!Array.isArray(raw.subjects)) return null;
  return {
    version: 2,
    subjects: storedSubjects(raw.subjects),
    hiddenCount: Number(raw.hiddenCount ?? 0),
    unsupported: Array.isArray(raw.unsupported)
      ? raw.unsupported.filter((item): item is string => typeof item === "string")
      : [],
    ...(typeof raw.explanation === "string" ? { explanation: raw.explanation } : {}),
    ...(typeof raw.coverageNote === "string" ? { coverageNote: raw.coverageNote } : {}),
    ...(raw.answer && typeof raw.answer === "object" ? {
      answer: {
        note: typeof (raw.answer as Record<string, unknown>).note === "string" ? String((raw.answer as Record<string, unknown>).note) : "",
        facts: Array.isArray((raw.answer as Record<string, unknown>).facts)
          ? ((raw.answer as Record<string, unknown>).facts as unknown[]).filter((fact): fact is { subjectId: string; text: string } => {
            if (!fact || typeof fact !== "object") return false;
            const entry = fact as Record<string, unknown>;
            return typeof entry.subjectId === "string" && typeof entry.text === "string";
          })
          : [],
        hiddenCount: Number((raw.answer as Record<string, unknown>).hiddenCount ?? 0),
      },
    } : {}),
    ...(raw.draftAmount && typeof raw.draftAmount === "object"
      ? {
        draftAmount: {
          amountCents: Number((raw.draftAmount as Record<string, unknown>).amountCents ?? 0),
          currency: String((raw.draftAmount as Record<string, unknown>).currency ?? ""),
        },
      }
      : {}),
    ...(raw.receiptRead === true ? { receiptRead: true } : {}),
  };
}
