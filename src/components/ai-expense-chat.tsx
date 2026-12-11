"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Bell,
  Check,
  ChevronDown,
  FileText,
  HandCoins,
  ImagePlus,
  Info,
  Link2,
  MessageCircle,
  MessageSquare,
  Pencil,
  Receipt,
  RefreshCcw,
  SendHorizonal,
  Scale,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  Users,
  X,
} from "lucide-react";
import { api, apiCached, ApiClientError, amountInputToCents, CURRENCIES, todayStr, useApiData } from "@/lib/client";
import { fmtMoney } from "@/lib/money";
import {
  STALE_PREVIEW_MESSAGE,
  buildDraftPreview,
  draftContentEquals,
  type AiDraftInput,
  type AiDraftItem,
  type AiDraftPreview,
} from "@/lib/ai-expense-draft";
import { DraftSaveCoordinator } from "@/lib/ai-draft-save";
import { prepareReceiptImage } from "@/lib/receipt-image";
import { Button, Card, Chip, IconButton, Input, Modal, Money, Select, toast } from "./ui";
import { CHAT_ACTION_FOCUS } from "./ai-chat/focus";
import { postChatAttempt } from "./ai-chat/transport";
import {
  SendFailureNotice,
  classifySendFailure,
  conflictNotice,
  noticeForReconcile,
  notConfirmedNotice,
  notSentNotice,
  planSendAfterPending,
  reconcileClientRequest,
  settleComposer,
  unfinishedNotice,
  waitingNotice,
  withResend,
  type RequestReconcile,
  type SendAttempt,
  type SendNotice,
} from "./ai-chat/send-recovery";

interface AiMember {
  id: number;
  displayName: string;
  username: string;
}

interface AiCategory {
  id: number;
  name: string;
  icon: string | null;
}

interface AiAttachment {
  id: number;
  filename: string;
  mime: string;
  sizeBytes: number;
}

export interface AiRecordLink {
  kind: string;
  label: string;
  href: string;
  recordId: number | null;
  groupId?: number | null;
  groupName?: string | null;
}

export interface AiCheckedFact {
  text: string;
  scope: "group" | "across_groups" | "total" | "hypothetical" | "record" | "user_stated";
  groupId: number | null;
  groupName: string | null;
  informational: boolean;
  hypothetical?: boolean;
  baseline?: boolean;
  evidence?: AiRecordLink[];
}

export interface AiEvidencePerson {
  id: number;
  name: string;
  username?: string | null;
  linkable?: boolean;
}

export interface AiEvidenceShare {
  person: AiEvidencePerson;
  cents: number;
}

export interface AiEvidenceContribution {
  kind: string;
  recordId: number;
  title: string;
  href: string;
  amountCents: number;
  currency: string;
  date?: string | null;
}

export interface AiEvidenceGroup {
  id: number;
  name: string;
}

export interface AiRecordSubject {
  kind: "record";
  id: string;
  recordKind: string;
  recordId: number;
  title: string;
  date: string | null;
  group: AiEvidenceGroup | null;
  currency: string;
  amountCents: number;
  payer: AiEvidencePerson | null;
  shares: AiEvidenceShare[];
  href: string;
  receiptHref: string | null;
  detail?: string;
}

export interface AiBalanceSubject {
  kind: "balance";
  id: string;
  person: AiEvidencePerson;
  scope: "group" | "outside_groups";
  group: AiEvidenceGroup | null;
  currency: string;
  direction: "you_owe" | "owes_you" | "settled";
  amountCents: number;
  contributing: AiEvidenceContribution[];
  contributingRefs?: string[];
  contributingHidden?: number;
  groupBalancesHref: string | null;
  hypothetical?: boolean;
}

export interface AiAggregateSubject {
  kind: "aggregate";
  id: string;
  measure: "total_spend" | "your_share" | "paid_by" | "you_owe_total" | "owed_to_you_total" | "what_if";
  payer: AiEvidencePerson | null;
  scope: "group" | "across_groups" | "all";
  group: AiEvidenceGroup | null;
  currency: string;
  amountCents: number;
  count: number;
  records?: AiEvidenceContribution[];
  recordRefs?: string[];
  recordsHidden?: number;
}

export type AiEvidenceSubject = AiRecordSubject | AiBalanceSubject | AiAggregateSubject;

export interface AiCheck {
  status?: "checked" | "partial" | "mismatch" | "none";
  facts?: AiCheckedFact[];
  unverified?: string[];
  unverifiedReasons?: Record<string, "draft" | "ambiguous" | "commentary">;
  unverifiedCount?: number;
  unverifiedListedCount?: number;
  contradictions?: string[];
  subjects?: AiEvidenceSubject[];
  hiddenCount?: number;
  unsupported?: string[];
  unchecked?: boolean;
  answer?: { note: string; facts: { subjectId: string; text: string }[]; hiddenCount: number };
  appliesTo?: "original_suggestion" | "current_answer";
}

interface AiConfirmationEvent {
  type: "expense_confirmed";
  expenseId: number;
  href: string;
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  receipt?: { location: "private_chat"; messageId: number } | null;
}

interface AiMessage {
  id: number;
  role: "user" | "assistant";
  body: string;
  status: string;
  clientRequestId?: string | null;
  requestState?: "answered" | "running" | "unfinished" | null;
  sourceCount?: number | null;
  contributorSourceCount?: number | null;
  contextSourceCount?: number | null;
  createdAt: string;
  attachments: AiAttachment[];
  links: AiRecordLink[];
  check?: AiCheck | null;
  event?: AiConfirmationEvent | null;
  proposal?: AiProposal | null;
}

export interface AiSourceItem {
  ref: string;
  kind: string;
  label: string;
  date?: string;
  amount?: string;
  currency?: string;
  href: string;
  contributes?: boolean;
}

export interface AiSourcePage {
  total: number;
  contributorTotal?: number;
  contextTotal?: number;
  items: AiSourceItem[];
  next: string | null;
}

export interface AiProposalShare {
  userId: number;
  name: string;
  amountCents: number;
}

export interface AiProposalSaved {
  expenseId: number;
  href: string;
  title: string;
  amountCents: number;
  currency: string;
  date: string;
  payerName: string;
  shares: AiProposalShare[];
  receipt?: { location: "private_chat"; messageId: number } | null;
}

export interface AiProposal {
  draftId: number;
  state: "pending" | "saved" | "cancelled" | "replaced";
  title: string;
  amountCents: number;
  currency: string;
  savedWithEdits?: boolean;
  saved: AiProposalSaved | null;
}

interface AiDraftPayload {
  id: number;
  state: "draft" | "confirmed" | "cancelled";
  fields: AiDraftInput | null;
  preview: AiDraftPreview | null;
  proposal?: AiDraftInput | null;
  edited?: boolean;
  revision: string;
  confirmedExpenseId: number | null;
  createdAt: string;
  updatedAt: string;
}

interface AiChatData {
  group: { id: number; name: string; currency: string };
  members: AiMember[];
  categories: AiCategory[];
  conversation: { id: number } | null;
  messages: AiMessage[];
  activeDraft: AiDraftPayload | null;
  hasMore: boolean;
}

interface AiSendResponse {
  messages?: AiMessage[];
  userMessage?: AiMessage;
  assistantMessage?: AiMessage;
  activeDraft?: AiDraftPayload | null;
  error?: string;
  hasMore?: boolean;
  status?: string;
  clientRequestId?: string;
  retryAfterMs?: number;
}

interface PickedFile {
  key: string;
  file: File;
  previewUrl: string;
}

const MAX_FILES = 2;
const ZERO_DECIMAL = new Set(["JPY", "KRW"]);

function newId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function unitsText(cents: number, currency: string): string {
  return (cents / 100).toFixed(ZERO_DECIMAL.has(currency) ? 0 : 2);
}

function timeText(value: string): string {
  return new Date(value).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

function shareName(members: AiMember[], userId: number): string {
  return members.find((member) => member.id === userId)?.displayName ?? `Member ${userId}`;
}

function defaultItem(participants: AiDraftInput["participants"]): AiDraftItem {
  return { name: "Item", amountCents: 0, participantIds: participants.map((participant) => participant.userId) };
}

function draftFromResponse(draft: AiDraftPayload | null): AiDraftInput | null {
  return draft?.fields ?? null;
}

function draftServerKey(draft: AiDraftPayload | null): string {
  return draft ? `${draft.id}:${draft.updatedAt}` : "none";
}

function itemParticipants(draft: AiDraftInput): number[] {
  return [...new Set((draft.items ?? []).flatMap((item) => item.participantIds))];
}

const SPLIT_LABELS: Record<AiDraftInput["splitMethod"], string> = {
  equal: "Equally",
  exact: "Exact amounts",
  percentage: "Percentages",
  shares: "Shares",
  itemized: "By item",
};

export function dateText(value: string): string {
  const date = new Date(`${value}T00:00:00`);
  if (!value || Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function readableLabel(label: string): string {
  return label.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_, year: string, month: string, day: string) =>
    dateText(`${year}-${month}-${day}`)
  );
}

function DateSafeText({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\b\d{4}-\d{2}-\d{2}\b)/g).map((part, index) =>
        /^\d{4}-\d{2}-\d{2}$/.test(part)
          ? <span key={index} className="whitespace-nowrap">{part}</span>
          : part
      )}
    </>
  );
}

export type AnswerBlock = { kind: "paragraph"; text: string } | { kind: "list"; items: string[] };

const ANSWER_MARKER = /\[\[(expense|payment|adjustment|group|person|comment|receipt|message|recurring|unit|activity|notification|nudge|friend_request):(\d+)\]\]/g;

export function displayAnswerBody(body: string, links: AiRecordLink[] = []): string {
  const labels = new Map(links.map((link) => [`${link.kind}:${link.recordId}`, link.label]));
  return body
    .replace(ANSWER_MARKER, (_marker, kind: string, rawId: string) => labels.get(`${kind}:${rawId}`) ?? "")
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]+([.,;!?:])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n");
}

export function answerBlocks(body: string): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  let bullets: string[] = [];
  function flushBullets() {
    if (bullets.length === 0) return;
    blocks.push({ kind: "list", items: bullets });
    bullets = [];
  }
  for (const line of body.split("\n")) {
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2));
      continue;
    }
    flushBullets();
    if (!line.trim()) continue;
    blocks.push({ kind: "paragraph", text: line });
  }
  flushBullets();
  return blocks;
}

export function isErrorMessage(status: string): boolean {
  return status === "error";
}

export function AnswerBody({ body, links, note }: { body: string; links?: AiRecordLink[]; note?: string }) {
  const withoutNote = note && body.startsWith(note) ? body.slice(note.length).replace(/^\s+/, "") : body;
  const text = displayAnswerBody(withoutNote, links);
  return (
    <div className="space-y-1">
      {note && (
        <p className="mb-1 border-b border-line pb-1 text-meta text-ink-faint" data-assistant-note>
          {"Assistant's note: "}{note}
        </p>
      )}
      {answerBlocks(text).map((block, index) =>
        block.kind === "list" ? (
          <ul key={index} className="my-1 list-disc space-y-0.5 pl-5">
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex} className="break-words whitespace-pre-wrap"><DateSafeText text={item} /></li>
            ))}
          </ul>
        ) : (
          <p key={index} className="break-words whitespace-pre-wrap"><DateSafeText text={block.text} /></p>
        )
      )}
    </div>
  );
}

function FactLabel({ fact }: { fact: AiCheckedFact }) {
  if (fact.scope === "user_stated") {
    return <span className="shrink-0 rounded-full bg-accent-soft px-1.5 py-0.5 text-meta font-medium text-accent-dark">You said</span>;
  }
  if (fact.baseline) {
    return <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-meta text-ink-faint">Now</span>;
  }
  if (fact.hypothetical || fact.scope === "hypothetical") {
    return <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-meta text-ink-faint">Hypothetical</span>;
  }
  if (fact.informational || fact.scope === "across_groups") {
    return <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-meta text-ink-faint">Info only</span>;
  }
  return null;
}

const CURRENCY_CODE = /\b(?:USD|EUR|GBP|JPY|KRW|INR|CAD|AUD|CHF|CNY|SEK|NOK|DKK|PLN|BRL|MXN|NZD|SGD|HKD|CZK|TRY|AED)\b/;

export function hasCurrencyAmount(text: string): boolean {
  if (!/\d/.test(text)) return false;
  return /[$€£¥₹₩₽]/.test(text) || CURRENCY_CODE.test(text) || /\b(?:dollars?|euros?|pounds?|yen|rupees?)\b/i.test(text);
}

export function listableUnverified(items: string[]): string[] {
  return items.filter(hasCurrencyAmount);
}

function uniqueTexts(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function checkHasContent(check: AiCheck): boolean {
  return (check.subjects?.length ?? 0) > 0 ||
    (check.facts?.length ?? 0) > 0 ||
    check.status === "mismatch" ||
    check.status === "partial" ||
    (check.unverifiedCount ?? 0) > 0 ||
    (check.contradictions?.length ?? 0) > 0 ||
    listableUnverified(check.unverified ?? []).length > 0;
}

export function proposalCheckLabel(check: AiCheck): string {
  return check.appliesTo === "current_answer" ? "Checks on this answer" : "Checks on the original suggestion";
}

function evidenceLinkText(link: AiRecordLink, currentGroupId?: number): string {
  const label = readableLabel(link.label);
  const showGroup = link.groupName && link.groupId != null && link.groupId !== currentGroupId && link.groupName !== label;
  return showGroup ? `${label} · ${link.groupName}` : label;
}

export const RECORD_CHIP_CLASS = "inline-flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-line bg-card px-2.5 py-1 text-left text-meta text-ink-soft transition-colors hover:bg-subtle hover:text-ink focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent";

function EvidenceLinks({ evidence, currentGroupId }: { evidence: AiRecordLink[]; currentGroupId?: number }) {
  if (evidence.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {evidence.map((link) => {
        const Icon = RECORD_ICONS[link.kind] ?? Link2;
        return (
          <Link
            key={`${link.kind}:${link.href}:${link.label}`}
            href={link.href}
            className={RECORD_CHIP_CLASS}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">{evidenceLinkText(link, currentGroupId)}</span>
          </Link>
        );
      })}
    </div>
  );
}

function PersonName({ person }: { person: AiEvidencePerson }) {
  if (person.linkable === false) return <span className="break-words">{person.name}</span>;
  return (
    <Link href={`/people/${person.id}`} className="inline-flex min-h-11 items-center break-words underline decoration-line underline-offset-2 hover:text-ink">
      {person.name}{person.username ? ` (${person.username})` : ""}
    </Link>
  );
}

function subjectHeading(subjects: AiEvidenceSubject[]): string {
  if (subjects.length === 0) return "From your ledger";
  const records = subjects.filter((subject) => subject.kind === "record").length;
  if (records > 0) return `From your ledger · ${records} record${records === 1 ? "" : "s"}`;
  const balances = subjects.filter((subject) => subject.kind === "balance").length;
  if (balances > 0) return `From your ledger · ${balances} balance${balances === 1 ? "" : "s"}`;
  return `From your ledger · ${subjects.length} total${subjects.length === 1 ? "" : "s"}`;
}

function RecordSubjectRow({ subject }: { subject: AiRecordSubject }) {
  const nonFinancial = ["comment", "message", "receipt", "activity", "notification", "nudge", "friend_request", "unit", "group", "person"].includes(subject.recordKind);
  return (
    <li
      className="min-w-0 text-meta text-ink-soft"
      data-subject={`${subject.recordKind}:${subject.recordId}`}
      data-subject-id={subject.id}
      data-payer-id={subject.payer?.id ?? ""}
      data-amount-cents={subject.amountCents}
      data-currency={subject.currency}
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <Link href={subject.href} className="inline-flex min-h-11 min-w-0 items-center break-words font-medium text-ink underline decoration-line underline-offset-2 hover:text-ink-soft">
          {subject.title}
        </Link>
        <span className="shrink-0 text-ink-faint">, #{subject.recordId}</span>
        {!nonFinancial && <span className="shrink-0 tabular-nums">, {fmtMoney(subject.amountCents, subject.currency)}</span>}
        {!nonFinancial && subject.payer && <span>, paid by <PersonName person={subject.payer} /></span>}
      </div>
      {nonFinancial && subject.detail && <p className="min-w-0 break-words">{subject.detail}</p>}
      {!nonFinancial && (subject.group || subject.date || !subject.payer) && (
        <p className="min-w-0 break-words">
          {[subject.payer ? "" : "Payer unknown", subject.group?.name ?? "", subject.date ?? ""].filter(Boolean).join(" · ")}
        </p>
      )}
      {subject.shares.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {subject.shares.map((share) => (
            <li
              key={share.person.id}
              className="min-w-0 break-words"
              data-share-person-id={share.person.id}
              data-share-cents={share.cents}
            >
              <PersonName person={share.person} /> share {fmtMoney(share.cents, subject.currency)}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-0.5 flex flex-wrap gap-x-2">
        <Link href={subject.href} className="inline-flex min-h-11 items-center underline decoration-line underline-offset-2">Open record</Link>
        {subject.receiptHref && <Link href={subject.receiptHref} className="inline-flex min-h-11 items-center underline decoration-line underline-offset-2">Receipt</Link>}
      </p>
    </li>
  );
}

function BalanceSubjectRow({ subject }: { subject: AiBalanceSubject }) {
  const amount = <span className="tabular-nums">{fmtMoney(subject.amountCents, subject.currency)}</span>;
  const scope = subject.scope === "outside_groups" ? " · Outside groups" : subject.group ? ` · ${subject.group.name}` : "";
  return (
    <li
      className="min-w-0 text-meta text-ink-soft"
      data-subject={`balance:${subject.person.id}`}
      data-subject-id={subject.id}
      data-what-if={subject.hypothetical ? "true" : undefined}
    >
      <p className="min-w-0 break-words">
        {subject.hypothetical ? "What-if, not in your ledger: " : ""}
        {subject.direction === "you_owe"
          ? <>You {subject.hypothetical ? "would owe" : "owe"} <PersonName person={subject.person} /> {amount}</>
          : subject.direction === "settled"
            ? <>You and <PersonName person={subject.person} /> {subject.hypothetical ? "would be settled" : "are settled"}</>
            : <><PersonName person={subject.person} /> {subject.hypothetical ? "would owe you" : "owes you"} {amount}</>}
        {scope}
      </p>
      {subject.groupBalancesHref && (
        <p className="mt-0.5">
          <Link href={subject.groupBalancesHref} className="inline-flex min-h-11 items-center underline decoration-line underline-offset-2">Group balances</Link>
        </p>
      )}
      {subject.contributing.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {subject.contributing.map((entry) => (
            <li key={`${entry.kind}:${entry.recordId}`} className="min-w-0 break-words">
              <Link href={entry.href} className="inline-flex min-h-11 items-center underline decoration-line underline-offset-2">{entry.title}</Link>
              {" "}· {fmtMoney(entry.amountCents, entry.currency)}
            </li>
          ))}
        </ul>
      )}
      {(subject.contributingHidden ?? 0) > 0 && (
        <p className="mt-0.5">and {subject.contributingHidden} more in Sources</p>
      )}
    </li>
  );
}

function AggregateSubjectRow({ subject }: { subject: AiAggregateSubject }) {
  const measure = subject.measure === "your_share"
    ? "Your share"
    : subject.measure === "paid_by"
      ? `Paid by ${subject.payer?.name ?? "someone"}`
      : subject.measure === "you_owe_total"
        ? "You owe in total"
        : subject.measure === "owed_to_you_total"
          ? "Owed to you in total"
          : subject.measure === "what_if"
            ? "What-if, not in your ledger"
            : "Total spend";
  const scope = subject.scope === "across_groups" ? "across groups" : subject.group?.name ?? "all groups";
  const recordLinks = subject.records ?? [];
  const shown = recordLinks.slice(0, 3);
  const remaining = (subject.recordRefs?.length ?? recordLinks.length) - shown.length;
  return (
    <li className="min-w-0 text-meta text-ink-soft" data-subject={`aggregate:${subject.id}`} data-subject-id={subject.id}>
      <p className="min-w-0 break-words">
        {measure} · <span className="tabular-nums">{fmtMoney(subject.amountCents, subject.currency)}</span>
        {subject.measure === "you_owe_total" || subject.measure === "owed_to_you_total"
          ? ` · ${subject.count} ${subject.count === 1 ? "person" : "people"} · ${scope}`
          : subject.count > 0 ? ` · ${subject.count} record${subject.count === 1 ? "" : "s"} · ${scope}` : ` · ${scope}`}
      </p>
      {shown.length > 0 && (
        <ul className="mt-0.5 space-y-0.5">
          {shown.map((entry) => (
            <li key={`${entry.kind}:${entry.recordId}`} className="min-w-0 break-words">
              <Link href={entry.href} className="inline-flex min-h-11 items-center underline decoration-line underline-offset-2">{entry.title}</Link>
            </li>
          ))}
          {remaining > 0 && <li className="min-w-0 break-words">and {remaining} more in Sources</li>}
        </ul>
      )}
    </li>
  );
}

function SubjectRow({ subject }: { subject: AiEvidenceSubject }) {
  if (subject.kind === "record") return <RecordSubjectRow subject={subject} />;
  if (subject.kind === "balance") return <BalanceSubjectRow subject={subject} />;
  return <AggregateSubjectRow subject={subject} />;
}

function LedgerBreakdownView({ check, label }: { check: AiCheck; label?: string }) {
  const subjects = check.subjects ?? [];
  const unsupported = check.unsupported ?? [];
  const hiddenCount = check.hiddenCount ?? 0;
  const HeadingIcon = unsupported.length > 0 ? Info : ShieldCheck;
  const heading = check.unchecked
    ? "Not checked · stored before typed facts"
    : subjects.length === 0 && hiddenCount > 0
    ? `From your ledger · ${hiddenCount} record${hiddenCount === 1 ? "" : "s"} read`
    : subjectHeading(subjects);
  return (
    <div
      data-testid="ledger-breakdown"
      className="mt-1.5 min-w-0 overflow-hidden rounded-lg border border-line bg-card text-left"
    >
      {label && <p className="px-2 pt-2 text-meta font-medium text-ink-faint">{label}</p>}
      <p className="flex min-h-11 items-center gap-1.5 px-2 text-meta font-medium text-ink-soft" data-breakdown-state={check.unchecked ? "not-checked" : unsupported.length > 0 ? "not-found" : "ledger"}>
        <HeadingIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 break-words">{heading}</span>
      </p>
      <ul className="space-y-1.5 px-2 pb-2">
        {subjects.map((subject) => <SubjectRow key={`${subject.kind}:${subject.id}`} subject={subject} />)}
      </ul>
      {hiddenCount > 0 && subjects.length > 0 && (
        <p className="px-2 pb-2 text-meta text-ink-faint">{hiddenCount} more not shown</p>
      )}
      {unsupported.length > 0 && (
        <div className="border-t border-line px-2 py-1.5">
          <p className="text-meta font-medium text-ink-soft">Not found in the ledger records read for this answer</p>
          <p className="min-w-0 break-words text-meta text-ink-soft">{unsupported.join(", ")}</p>
        </div>
      )}
    </div>
  );
}

function LegacyFactsView({ check, label, currentGroupId }: { check: AiCheck; label?: string; currentGroupId?: number }) {
  const facts = check.facts ?? [];
  const unverified = uniqueTexts(listableUnverified(check.unverified ?? []));
  const unverifiedCount = Math.max(0, check.unverifiedCount ?? unverified.length);
  const moreUnverified = Math.max(0, unverifiedCount - (check.unverifiedListedCount ?? unverified.length));
  const contradictions = uniqueTexts(
    (check.contradictions ?? []).length > 0
      ? check.contradictions ?? []
      : check.status === "mismatch" ? listableUnverified(check.unverified ?? []) : []
  );
  const contradictionKeys = new Set(contradictions.map((text) => text.trim()));
  const unchecked = unverified.filter((text) => !contradictionKeys.has(text.trim()));
  const showFacts = facts.length > 0;
  if (facts.length === 0 && unchecked.length === 0 && moreUnverified === 0 && contradictions.length === 0) return null;
  const mismatch = contradictions.length > 0 || check.status === "mismatch";
  const partial = check.status === "partial" || (!mismatch && unchecked.length > 0);
  const HeadingIcon = mismatch || partial ? Info : ShieldCheck;
  const heading = mismatch
    ? "Doesn't match your ledger"
    : partial
      ? `Not checked${unchecked.length > 0 ? ` · ${unchecked.length}` : ""}`
      : `From your ledger · ${facts.length} record${facts.length === 1 ? "" : "s"}`;
  const reasonBadge = (text: string) => {
    const reason = check.unverifiedReasons?.[text];
    return reason === "draft" ? "Draft, not saved" : reason === "ambiguous" ? "Couldn't tell which" : reason === "commentary" ? "Commentary" : "Not checked";
  };
  return (
    <div
      data-testid="ledger-breakdown"
      data-breakdown-state={mismatch ? "mismatch" : partial ? "partial" : "ledger"}
      className={`mt-1.5 min-w-0 overflow-hidden rounded-lg border text-left ${mismatch ? "border-danger bg-danger-soft" : "border-line bg-card"}`}
    >
      {label && <p className="px-2 pt-2 text-meta font-medium text-ink-faint">{label}</p>}
      <p className="flex min-h-11 items-center gap-1.5 px-2 text-meta font-medium text-ink-soft">
        <HeadingIcon className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 break-words">{heading}</span>
      </p>
      <ul className="space-y-1 px-2 pb-2">
        {contradictions.map((text, index) => (
          <li key={`contradiction-${index}`} className="flex flex-wrap items-start gap-x-1.5 gap-y-1 text-meta text-danger">
            <span className="min-w-0 break-words"><DateSafeText text={text} /></span>
            <span className="shrink-0 rounded-full bg-danger px-1.5 py-0.5 text-meta font-medium text-on-danger">{"Doesn't match"}</span>
          </li>
        ))}
        {showFacts && facts.map((fact, index) => (
          <li key={index} className="min-w-0 text-meta text-ink-soft">
            <div className="flex flex-wrap items-start gap-x-1.5 gap-y-0.5">
              <span className="min-w-0 break-words"><DateSafeText text={fact.text} /></span>
              <FactLabel fact={fact} />
            </div>
            <EvidenceLinks evidence={fact.evidence ?? []} currentGroupId={currentGroupId} />
          </li>
        ))}
        {unchecked.map((text, index) => (
          <li key={`unverified-${index}`} className="flex flex-wrap items-start gap-x-1.5 gap-y-1 text-meta text-ink-soft">
            <span className="min-w-0 break-words"><DateSafeText text={text} /></span>
            <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-meta text-ink-faint">{reasonBadge(text)}</span>
          </li>
        ))}
        {moreUnverified > 0 && (
          <li className="flex flex-wrap items-start gap-x-1.5 gap-y-1 text-meta text-ink-soft">
            <span className="min-w-0 break-words">{moreUnverified} more figure{moreUnverified === 1 ? "" : "s"} not checked</span>
            <span className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-meta text-ink-faint">Not checked</span>
          </li>
        )}
      </ul>
    </div>
  );
}

export function CheckedFacts({ check, currentGroupId, label }: { check: AiCheck; currentGroupId?: number; label?: string }) {
  if ((check.subjects?.length ?? 0) > 0 || (check.unsupported?.length ?? 0) > 0 || (check.hiddenCount ?? 0) > 0) {
    return <LedgerBreakdownView check={check} label={label} />;
  }
  return <LegacyFactsView check={check} label={label} currentGroupId={currentGroupId} />;
}

const RECORD_ICONS: Record<string, typeof Receipt> = {
  expense: Receipt,
  payment: HandCoins,
  repayment: HandCoins,
  adjustment: SlidersHorizontal,
  group: Users,
  balances: Users,
  person: UserRound,
  comment: MessageSquare,
  receipt: FileText,
  message: MessageCircle,
  recurring: RefreshCcw,
  unit: Scale,
  activity: ScrollText,
  notification: Bell,
};

interface LinkPressEvent {
  target: EventTarget | null;
  preventDefault: () => void;
  type?: string;
  button?: number;
  isPrimary?: boolean;
  pointerType?: string;
}

function linkPressTarget(event: { target: EventTarget | null }): boolean {
  const target = event.target as { closest?: (selector: string) => unknown } | null;
  return Boolean(target?.closest?.("a[href]"));
}

export function keepComposerFocusOnLinkPress(event: LinkPressEvent): boolean {
  if (!linkPressTarget(event)) return false;
  if (event.type === "mousedown" && event.button !== undefined && event.button !== 0) return false;
  if (event.type === "pointerdown" && (event.isPrimary === false || (event.button !== undefined && event.button !== 0))) {
    return false;
  }
  event.preventDefault();
  return true;
}

export function refocusComposerAfterLinkActivation(
  event: {
    target: EventTarget | null;
    button?: number;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
  },
  focusComposer: () => void
): boolean {
  if (!linkPressTarget(event)) return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  focusComposer();
  return true;
}

export function RecordChip({
  link,
  currentGroupId,
  groupCount,
}: {
  link: AiMessage["links"][number];
  currentGroupId: number;
  groupCount: number;
}) {
  const Icon = RECORD_ICONS[link.kind] ?? Link2;
  return (
    <Link
      href={link.href}
      className={RECORD_CHIP_CLASS}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{recordChipText(link, currentGroupId, groupCount)}</span>
    </Link>
  );
}

export function recordChipText(link: AiMessage["links"][number], currentGroupId: number, groupCount: number): string {
  const label = readableLabel(link.label);
  const showGroup = link.groupId != null && link.groupName && link.groupName !== label && (link.groupId !== currentGroupId || groupCount > 1);
  return showGroup ? `${label} · ${link.groupName}` : label;
}

export function visibleSourceLinks(links: AiMessage["links"], expanded: boolean): AiMessage["links"] {
  return expanded ? links : links.slice(0, 4);
}

export function sourceToggleText(total: number, expanded: boolean): string {
  return expanded ? "Show fewer sources" : `Show ${total - 4} more sources`;
}

export function sourceSummaryText(shown: number, total: number): string {
  return `Showing ${shown} of ${total} sources`;
}

export function sourceBreakdownText(contributors: number, context: number): string {
  const records = (count: number) => `${count} record${count === 1 ? "" : "s"}`;
  if (contributors > 0 && context > 0) return `${records(contributors)} counted · ${context} more used for context`;
  if (contributors > 0) return `${records(contributors)} counted`;
  if (context > 0) return `${records(context)} used for context`;
  return "";
}

export function sourceSectionText(kind: "contributor" | "context", shown: number, total: number): string {
  const label = kind === "contributor" ? "Records counted in the answer" : "Also used for context";
  return total > shown ? `${label} (${shown} of ${total})` : `${label} (${total})`;
}

export function showAllSourcesText(total: number): string {
  return `Show all ${total} sources`;
}

export function clientTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function messageSourcesPath(
  groupId: number,
  messageId: number,
  after?: string | null,
  timeZone?: string | null
): string {
  const base = `/api/groups/${groupId}/ai-chat/messages/${messageId}/sources`;
  const params = new URLSearchParams();
  if (after) params.set("after", after);
  if (timeZone) params.set("timeZone", timeZone);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

export function mergeSourcePage(
  current: AiSourceItem[],
  page: AiSourcePage
): { items: AiSourceItem[]; next: string | null; total: number; contributorTotal: number; contextTotal: number } {
  const seen = new Set(current.map((item) => item.ref));
  const items = [...current, ...page.items.filter((item) => !seen.has(item.ref))];
  return {
    items,
    next: page.next,
    total: page.total,
    contributorTotal: page.contributorTotal ?? items.filter((item) => item.contributes !== false).length,
    contextTotal: page.contextTotal ?? items.filter((item) => item.contributes === false).length,
  };
}

export function loadSourcesPage(
  groupId: number,
  messageId: number,
  after?: string | null,
  timeZone: string = clientTimeZone()
): Promise<AiSourcePage> {
  return api<AiSourcePage>(messageSourcesPath(groupId, messageId, after, timeZone));
}

export function sourceAmountText(item: AiSourceItem): string {
  if (!item.amount) return "";
  const cents = amountInputToCents(item.amount);
  if (cents === null) return `${item.amount}${item.currency ? ` ${item.currency}` : ""}`;
  return fmtMoney(cents, item.currency || "USD");
}

export function SourceItemLink({ item }: { item: AiSourceItem }) {
  const amount = sourceAmountText(item);
  return (
    <Link
      href={item.href}
      className={`${RECORD_CHIP_CLASS} w-full justify-start gap-2 py-2 text-left`}
    >
      <span className="min-w-0 flex-1 break-words">{readableLabel(item.label)}</span>
      {item.date && <span className="shrink-0 text-ink-faint">{dateText(item.date)}</span>}
      {amount && <span className="shrink-0 font-medium text-ink-soft">{amount}</span>}
    </Link>
  );
}

export type SourceLoadTrigger = "initial" | "pointer" | "keyboard";

export function restoreSourceBrowserFocus(
  trigger: SourceLoadTrigger,
  hasNext: boolean,
  region: HTMLElement | null,
  status: HTMLElement | null,
  loadMore: HTMLElement | null
): HTMLElement | null {
  if (trigger !== "keyboard") return null;
  const target = hasNext ? loadMore : status ?? region?.querySelector<HTMLElement>("a[href]") ?? null;
  target?.focus({ preventScroll: true });
  return target;
}

export function SourceGroups({
  items,
  contributorTotal,
  contextTotal,
}: {
  items: AiSourceItem[];
  contributorTotal: number;
  contextTotal: number;
}) {
  const contributorItems = items.filter((item) => item.contributes !== false);
  const contextItems = items.filter((item) => item.contributes === false);
  if (contributorTotal <= 0) {
    return items.length > 0 ? (
      <ul className="mt-1 space-y-1">
        {items.map((item) => (
          <li key={item.ref}>
            <SourceItemLink item={item} />
          </li>
        ))}
      </ul>
    ) : null;
  }
  return (
    <>
      {contributorItems.length > 0 && (
        <>
          <p className="mt-1.5 text-meta font-medium text-ink-soft">
            {sourceSectionText("contributor", contributorItems.length, contributorTotal)}
          </p>
          <ul className="mt-1 space-y-1">
            {contributorItems.map((item) => (
              <li key={item.ref}>
                <SourceItemLink item={item} />
              </li>
            ))}
          </ul>
        </>
      )}
      {contextItems.length > 0 && (
        <>
          <p className="mt-1.5 text-meta font-medium text-ink-soft">
            {sourceSectionText("context", contextItems.length, contextTotal)}
          </p>
          <ul className="mt-1 space-y-1">
            {contextItems.map((item) => (
              <li key={item.ref}>
                <SourceItemLink item={item} />
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

export function SourceBrowser({
  groupId,
  messageId,
  total,
}: {
  groupId: number;
  messageId: number;
  total: number;
}) {
  const regionId = useId();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<AiSourceItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [pageTotal, setPageTotal] = useState(total);
  const [contributorTotal, setContributorTotal] = useState(0);
  const [contextTotal, setContextTotal] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const regionRef = useRef<HTMLDivElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<"button" | "status" | null>(null);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    restoreSourceBrowserFocus(
      "keyboard",
      pending === "button",
      regionRef.current,
      statusRef.current,
      loadMoreRef.current?.querySelector<HTMLElement>("button") ?? null
    );
  });

  async function load(after: string | null, trigger: SourceLoadTrigger = "initial") {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setError(null);
    try {
      const page = await loadSourcesPage(groupId, messageId, after);
      const merged = after
        ? mergeSourcePage(items, page)
        : {
          items: page.items,
          next: page.next,
          total: page.total,
          contributorTotal: page.contributorTotal ?? page.items.filter((item) => item.contributes !== false).length,
          contextTotal: page.contextTotal ?? page.items.filter((item) => item.contributes === false).length,
        };
      setItems(merged.items);
      setNext(merged.next);
      setPageTotal(merged.total);
      setContributorTotal(merged.contributorTotal);
      setContextTotal(merged.contextTotal);
      setLoaded(true);
      if (trigger === "keyboard") {
        pendingFocusRef.current = merged.next ? "button" : "status";
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "Could not load these sources.");
      if (trigger === "keyboard") {
        pendingFocusRef.current = "button";
      }
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    if (!loaded) void load(null);
  }

  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={toggle}
        className={`${RECORD_CHIP_CLASS} ${CHAT_ACTION_FOCUS} font-medium`}
      >
        {showAllSourcesText(total)}
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open && (
        <div
          ref={regionRef}
          id={regionId}
          role="region"
          aria-label="All sources of this answer"
          aria-busy={loading}
          className="mt-1.5 w-full rounded-lg border border-line bg-card p-2 text-left"
        >
          <p
            ref={statusRef}
            role="status"
            aria-live="polite"
            tabIndex={-1}
            className="rounded text-meta text-ink-soft focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent"
          >
            {sourceSummaryText(items.length, pageTotal)}
          </p>
          <SourceGroups items={items} contributorTotal={contributorTotal} contextTotal={contextTotal} />
          {next && (
            <div ref={loadMoreRef} className="mt-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                busy={loading}
                className={CHAT_ACTION_FOCUS}
                onClick={(event) => void load(next, event.detail === 0 ? "keyboard" : "pointer")}
              >
                Load more sources
              </Button>
            </div>
          )}
          {error && <p role="alert" className="mt-1 text-meta text-danger">{error}</p>}
        </div>
      )}
    </>
  );
}

export function messageAnchorId(messageId: number): string {
  return `ai-chat-message-${messageId}`;
}

export function scrollToChatMessage(messageId: number): void {
  if (typeof document === "undefined") return;
  document.getElementById(messageAnchorId(messageId))?.scrollIntoView({ block: "center", behavior: "smooth" });
}

export function ReceiptLocationNote({ messageId }: { messageId: number }) {
  return (
    <div className="mt-1.5 rounded-lg border border-line bg-subtle p-2">
      <p className="text-meta text-ink-soft">
        The receipt photo stays private in this chat and was not added to the expense.
      </p>
      <a
        href={`#${messageAnchorId(messageId)}`}
        onClick={(event) => {
          event.preventDefault();
          scrollToChatMessage(messageId);
        }}
        className={`mt-0.5 inline-flex min-h-11 items-center rounded-lg text-body font-medium text-accent transition-colors hover:text-accent-dark ${CHAT_ACTION_FOCUS}`}
      >
        View the photo in this chat
      </a>
    </div>
  );
}

export function RecordedExpenseCard({
  title,
  amountCents,
  currency,
  href,
  createdAt,
  receiptMessageId,
}: {
  title: string;
  amountCents: number;
  currency: string;
  href: string;
  createdAt: string;
  receiptMessageId?: number | null;
}) {
  return (
    <div className="w-full max-w-[85%] rounded-xl border border-line bg-card p-2.5">
      <p className="flex items-center gap-1.5 text-meta font-semibold text-accent">
        <Check className="h-4 w-4 shrink-0" aria-hidden /> Recorded
      </p>
      <div className="mt-0.5 flex min-w-0 items-baseline justify-between gap-2">
        <p className="min-w-0 break-words text-row font-medium">{title}</p>
        <Money cents={amountCents} currency={currency} className="shrink-0 font-semibold" />
      </div>
      <div className="mt-0.5 flex items-center justify-between gap-2">
        <Link
          href={href}
          className="inline-flex min-h-11 items-center gap-1 rounded-lg text-body font-medium text-accent transition-colors hover:text-accent-dark focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent"
        >
          View expense
        </Link>
        <span className="text-meta text-ink-faint">{timeText(createdAt)}</span>
      </div>
      {receiptMessageId != null && <ReceiptLocationNote messageId={receiptMessageId} />}
    </div>
  );
}

export function ChatActionError({
  title,
  message,
  onRetry,
  children,
}: {
  title: string;
  message?: string | null;
  onRetry: () => void;
  children?: ReactNode;
}) {
  return (
    <div role="alert" className="space-y-2 rounded-xl bg-danger-soft px-3 py-2 text-body text-danger">
      <p><span className="font-semibold">{title}</span> {message}</p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className={CHAT_ACTION_FOCUS}
          onMouseDown={(event) => event.preventDefault()}
          onClick={onRetry}
        >
          Try again
        </Button>
        {children}
      </div>
    </div>
  );
}

export function RecordLinks({
  links,
  currentGroupId,
  align = "start",
  groupId,
  messageId,
  sourceCount,
  contributorSourceCount,
  contextSourceCount,
}: {
  links: AiMessage["links"];
  currentGroupId: number;
  align?: "start" | "end";
  groupId?: number;
  messageId?: number;
  sourceCount?: number | null;
  contributorSourceCount?: number | null;
  contextSourceCount?: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const total = Math.max(sourceCount ?? 0, links.length);
  if (links.length === 0 && total === 0) return null;
  const contributors = contributorSourceCount ?? 0;
  const context = contextSourceCount ?? Math.max(0, total - contributors);
  const breakdown = sourceBreakdownText(contributors, context);
  const groupCount = new Set(
    links
      .map((link) => link.groupId)
      .filter((id): id is number => typeof id === "number")
  ).size;
  const browsable = sourceCount !== null && sourceCount !== undefined && sourceCount > links.length && groupId !== undefined && messageId !== undefined;
  const visible = visibleSourceLinks(links, expanded && !browsable);
  return (
    <div className={`mt-1 ${align === "end" ? "text-right" : ""}`}>
      <div className={`flex flex-wrap gap-1.5 ${align === "end" ? "justify-end" : ""}`}>
        {visible.map((link) => (
          <RecordChip
            key={`${link.kind}:${link.href}:${link.label}`}
            link={link}
            currentGroupId={currentGroupId}
            groupCount={groupCount}
          />
        ))}
        {!browsable && links.length > 4 && (
          <button
            type="button"
            aria-expanded={expanded}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setExpanded((value) => !value)}
            className={`${RECORD_CHIP_CLASS} ${CHAT_ACTION_FOCUS} font-medium`}
          >
            {sourceToggleText(links.length, expanded)}
            <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`} aria-hidden />
          </button>
        )}
      </div>
      {browsable && (
        <div className={`mt-1 ${align === "end" ? "flex flex-col items-end" : ""}`}>
          {breakdown && <p className="text-meta text-ink-faint">{breakdown}</p>}
          <SourceBrowser groupId={groupId} messageId={messageId} total={sourceCount} />
        </div>
      )}
    </div>
  );
}

export function proposalStatusLabel(proposal: AiProposal, activeDraftId: number | null): string {
  if (proposal.state === "pending") {
    return proposal.draftId === activeDraftId ? "Draft - not saved yet" : "Draft no longer open";
  }
  if (proposal.state === "saved") return "Saved";
  if (proposal.state === "cancelled") return "Cancelled - nothing was recorded";
  return "Replaced by a later draft";
}

export function proposalSavedWithEdits(proposal: AiProposal): boolean {
  if (typeof proposal.savedWithEdits === "boolean") return proposal.savedWithEdits;
  const saved = proposal.saved;
  if (!saved) return false;
  return saved.amountCents !== proposal.amountCents ||
    saved.currency !== proposal.currency ||
    saved.title !== proposal.title;
}

export function ProposalStatus({
  proposal,
  activeDraftId,
  receiptMessageId,
}: {
  proposal: AiProposal;
  activeDraftId: number | null;
  receiptMessageId?: number | null;
}) {
  const label = proposalStatusLabel(proposal, activeDraftId);
  const saved = proposal.saved;
  const savedTone = proposal.state === "saved" ? "border-owed bg-owed-soft" : "border-line bg-subtle";
  return (
    <div className={`mt-1.5 rounded-lg border p-2 text-left ${savedTone}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        {proposal.state === "saved"
          ? <Check className="h-4 w-4 shrink-0 text-owed" aria-hidden />
          : proposal.state === "cancelled"
            ? <X className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
            : proposal.state === "replaced"
              ? <RefreshCcw className="h-4 w-4 shrink-0 text-ink-faint" aria-hidden />
              : <Pencil className="h-4 w-4 shrink-0 text-accent-dark" aria-hidden />}
        <p className={`min-w-0 text-section font-semibold tracking-tight ${proposal.state === "saved" ? "text-owed" : "text-ink"}`}>
          {label}
        </p>
        {proposal.state === "saved" && proposalSavedWithEdits(proposal) && (
          <span className="shrink-0 rounded-full bg-card px-1.5 py-0.5 text-meta font-medium text-ink-soft">Saved with your edits</span>
        )}
      </div>
      {proposal.state === "saved" && saved && (
        <>
          <div className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-body">
            <Link
              href={saved.href}
              className="inline-flex min-h-11 min-w-0 items-center break-words font-medium text-accent transition-colors hover:text-accent-dark focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent"
            >
              {saved.title}
            </Link>
            <Money cents={saved.amountCents} currency={saved.currency} className="shrink-0 font-semibold" />
          </div>
          <p className="mt-0.5 text-meta text-ink-soft">
            {dateText(saved.date)}
            {saved.payerName ? ` · Paid by ${saved.payerName}` : ""}
          </p>
          <p className="mt-1 text-meta font-medium text-ink-soft">Saved shares</p>
          <ul className="mt-0.5 grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-2">
            {saved.shares.map((share) => (
              <li key={`${share.userId}:${share.name}`} className="flex items-baseline justify-between gap-2 text-body">
                <span className="min-w-0 truncate">{share.name}</span>
                <Money cents={share.amountCents} currency={saved.currency} className="shrink-0 font-medium" />
              </li>
            ))}
          </ul>
          {receiptMessageId != null && <ReceiptLocationNote messageId={receiptMessageId} />}
        </>
      )}
      {proposal.state === "saved" && !saved && (
        <p className="mt-1 text-meta text-ink-faint">The saved expense is not available to you.</p>
      )}
    </div>
  );
}

export function ProposalMessage({
  body,
  proposal,
  activeDraftId,
  check,
  currentGroupId,
  receiptMessageId,
  links,
}: {
  body: string;
  proposal: AiProposal;
  activeDraftId: number | null;
  check?: AiCheck | null;
  currentGroupId?: number;
  receiptMessageId?: number | null;
  links?: AiMessage["links"];
}) {
  const [showOriginal, setShowOriginal] = useState(false);
  const stale = proposal.state !== "pending" || proposal.draftId !== activeDraftId;
  const showCheck = check ? checkHasContent(check) : false;
  return (
    <div className="min-w-0">
      <ProposalStatus proposal={proposal} activeDraftId={activeDraftId} receiptMessageId={receiptMessageId} />
      {stale ? (
        <>
          <button
            type="button"
            aria-expanded={showOriginal}
            onClick={() => setShowOriginal((value) => !value)}
            className="mt-1 inline-flex min-h-11 items-center gap-1 rounded-lg text-meta font-medium text-ink-faint transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent"
          >
            {showOriginal ? "Hide original proposal" : "Show original proposal"}
            <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${showOriginal ? "rotate-180" : ""}`} aria-hidden />
          </button>
          {showOriginal && (
            <div className="mt-0.5 max-w-full">
              <div className="inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-bl-md bg-subtle px-3.5 py-2 text-left text-row text-ink-faint">
                <AnswerBody body={body} links={links} note={check?.answer?.note} />
              </div>
              {check && showCheck && (
                <CheckedFacts check={check} currentGroupId={currentGroupId} label={proposalCheckLabel(check)} />
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="mt-1 inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-bl-md bg-subtle px-3.5 py-2 text-left text-row text-ink">
            <AnswerBody body={body} links={links} note={check?.answer?.note} />
          </div>
          {check && showCheck && <CheckedFacts check={check} currentGroupId={currentGroupId} />}
        </>
      )}
    </div>
  );
}

export function draftChanges(
  fields: AiDraftInput,
  proposal: AiDraftInput,
  members: AiMember[],
  categories: AiCategory[]
): string[] {
  const changes: string[] = [];
  if (fields.title !== proposal.title) changes.push(`Title ${proposal.title} → ${fields.title}`);
  if (fields.amountCents !== proposal.amountCents || fields.currency !== proposal.currency) {
    changes.push(`Amount ${fmtMoney(proposal.amountCents, proposal.currency)} → ${fmtMoney(fields.amountCents, fields.currency)}`);
  }
  if (fields.date !== proposal.date) changes.push(`Date ${dateText(proposal.date)} → ${dateText(fields.date)}`);
  if (fields.payerId !== proposal.payerId) {
    changes.push(`Paid by ${shareName(members, proposal.payerId)} → ${shareName(members, fields.payerId)}`);
  }
  if (fields.splitMethod !== proposal.splitMethod) {
    changes.push(`Split ${SPLIT_LABELS[proposal.splitMethod]} → ${SPLIT_LABELS[fields.splitMethod]}`);
  }
  const proposalPeople = proposal.participants.map((participant) => participant.userId).sort((a, b) => a - b);
  const fieldsPeople = fields.participants.map((participant) => participant.userId).sort((a, b) => a - b);
  if (proposalPeople.join(",") !== fieldsPeople.join(",")) {
    changes.push(
      `People ${proposalPeople.map((id) => shareName(members, id)).join(", ")} → ${fieldsPeople.map((id) => shareName(members, id)).join(", ")}`
    );
  } else if (JSON.stringify(fields.participants) !== JSON.stringify(proposal.participants)) {
    changes.push("Split values edited");
  }
  if (fields.categoryId !== proposal.categoryId) {
    const categoryName = (id: number | null) => categories.find((category) => category.id === id)?.name ?? "No category";
    changes.push(`Category ${categoryName(proposal.categoryId)} → ${categoryName(fields.categoryId)}`);
  }
  if (fields.notes !== proposal.notes) changes.push("Notes edited");
  if ((fields.itemizedTaxCents ?? 0) !== (proposal.itemizedTaxCents ?? 0)) {
    changes.push(`Tax ${fmtMoney(proposal.itemizedTaxCents ?? 0, fields.currency)} → ${fmtMoney(fields.itemizedTaxCents ?? 0, fields.currency)}`);
  }
  if ((fields.itemizedTipCents ?? 0) !== (proposal.itemizedTipCents ?? 0)) {
    changes.push(`Tip ${fmtMoney(proposal.itemizedTipCents ?? 0, fields.currency)} → ${fmtMoney(fields.itemizedTipCents ?? 0, fields.currency)}`);
  }
  if (JSON.stringify(fields.items ?? null) !== JSON.stringify(proposal.items ?? null)) changes.push("Items edited");
  return changes;
}

export function AiExpenseChatPane({
  groupId,
  groupName,
  onBack,
}: {
  groupId: number;
  groupName: string;
  onBack?: () => void;
}) {
  const path = `/api/groups/${groupId}/ai-chat`;
  const { data, error, reloadFresh } = useApiData<AiChatData>(path, 0, { sync: false });
  const [messages, setMessages] = useState<AiMessage[] | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [activeDraft, setActiveDraft] = useState<AiDraftPayload | null>(null);
  const [fields, setFields] = useState<AiDraftInput | null>(null);
  const [preview, setPreview] = useState<AiDraftPreview | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [amountDrafts, setAmountDrafts] = useState<Record<string, string>>({});
  const [text, setText] = useState("");
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [preparingFiles, setPreparingFiles] = useState(0);
  const [sending, setSending] = useState(false);
  const [inFlightAttempt, setInFlightAttempt] = useState<SendAttempt<PickedFile> | null>(null);
  const [thinkingStage, setThinkingStage] = useState<string | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sendNotice, setSendNotice] = useState<SendNotice | null>(null);
  const [receiptNotice, setReceiptNotice] = useState<{ expenseId: number | null; messageId: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingDetails, setEditingDetails] = useState(false);
  const [draftSaver] = useState(() => new DraftSaveCoordinator<AiDraftInput, AiDraftPayload>({
    save: async ({ draftId, revision, fields: next }) => {
      const response = await api<{ activeDraft: AiDraftPayload }>(`/api/groups/${groupId}/ai-chat/draft`, {
        method: "PATCH",
        body: { draftId, draft: next, expectedRevision: revision },
      });
      return response.activeDraft;
    },
    idOf: (payload) => payload.id,
    revisionOf: (payload) => payload.revision,
    fieldsOf: (payload) => payload.fields,
    equals: draftContentEquals,
    isConflict: (error) => error instanceof ApiClientError && error.status === 409,
    onConflict: async () => {
      setDraftError(null);
      setConfirmError(null);
      setEditingDetails(false);
      setNotice(STALE_PREVIEW_MESSAGE);
      await reloadFresh();
    },
    onError: (error) => {
      setDraftError(error instanceof ApiClientError ? error.message : "Could not save these changes yet.");
    },
    onSaved: (payload) => {
      setActiveDraft(payload);
      setPreview(payload.preview);
      setDraftError(null);
    },
  }));
  const lastData = useRef<AiChatData | null>(null);
  const appliedDraftKey = useRef<string | null>(null);
  const confirmIds = useRef(new Map<string, string>());
  const fileInput = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const filesRef = useRef<PickedFile[]>([]);
  const preparingFilesRef = useRef(0);
  const textRef = useRef("");
  const sendBusy = useRef(false);
  const pendingSend = useRef<SendAttempt<PickedFile> | null>(null);
  const skipAutoScroll = useRef(false);
  const scrollAnchor = useRef<number | null>(null);

  const members = data?.members ?? [];

  useLayoutEffect(() => {
    if (!data || lastData.current === data) return;
    lastData.current = data;
    setMessages(data.messages);
    setHasMore(data.hasMore);
  }, [data]);

  useLayoutEffect(() => {
    if (!data) return;
    const key = draftServerKey(data.activeDraft);
    if (key === appliedDraftKey.current) return;
    appliedDraftKey.current = key;
    draftSaver.setCurrent(data.activeDraft);
    setActiveDraft(data.activeDraft);
    setFields(draftFromResponse(data.activeDraft));
    setPreview(data.activeDraft?.preview ?? null);
    setDraftError(null);
    setConfirmError(null);
    setAmountDrafts({});
  }, [data, draftSaver]);

  useEffect(() => {
    if (messages === null) return;
    if (skipAutoScroll.current) {
      skipAutoScroll.current = false;
      return;
    }
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages, inFlightAttempt]);

  useLayoutEffect(() => {
    if (scrollAnchor.current === null) return;
    const element = scroller.current;
    if (!element) return;
    element.scrollTop += element.scrollHeight - scrollAnchor.current;
    scrollAnchor.current = null;
  }, [messages]);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  useEffect(() => {
    textRef.current = text;
  }, [text]);

  useLayoutEffect(() => {
    const element = composer.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }, [text]);

  useEffect(() => {
    return () => {
      for (const picked of filesRef.current) URL.revokeObjectURL(picked.previewUrl);
    };
  }, []);

  function amountValue(key: string, cents: number, currency: string): string {
    return amountDrafts[key] ?? unitsText(cents, currency);
  }

  function changeAmount(key: string, raw: string, apply: (cents: number) => void) {
    setAmountDrafts((current) => ({ ...current, [key]: raw }));
    const cents = amountInputToCents(raw);
    if (cents !== null) apply(cents);
  }

  function nonNegativeAmountToCents(raw: string): number | null {
    const trimmed = raw.trim();
    if (trimmed === "" || /^[0.,]+$/.test(trimmed)) return 0;
    return amountInputToCents(trimmed);
  }

  function changeNonNegativeAmount(key: string, raw: string, apply: (cents: number) => void) {
    setAmountDrafts((current) => ({ ...current, [key]: raw }));
    const cents = nonNegativeAmountToCents(raw);
    if (cents !== null) apply(cents);
  }

  function commitAmount(key: string) {
    setAmountDrafts((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function applyDraft(draft: AiDraftPayload | null) {
    draftSaver.setCurrent(draft);
    setActiveDraft(draft);
    if (!draft) setEditingDetails(false);
    const next = draftFromResponse(draft);
    setFields(next);
    setPreview(draft?.preview ?? null);
    setDraftError(null);
    setConfirmError(null);
    setAmountDrafts({});
  }

  function recompute(next: AiDraftInput) {
    try {
      setPreview(buildDraftPreview(next));
      setDraftError(null);
    } catch (err) {
      setPreview(null);
      setDraftError(err instanceof Error ? err.message : "These values do not add up yet.");
    }
  }

  function editDraft(patch: Partial<AiDraftInput>): AiDraftInput | null {
    if (!fields) return null;
    let next: AiDraftInput = { ...fields, ...patch };
    if (next.splitMethod === "itemized") {
      const items = next.items ?? [];
      const total = items.reduce((sum, item) => sum + item.amountCents, 0) +
        (next.itemizedTaxCents ?? 0) + (next.itemizedTipCents ?? 0);
      next = { ...next, amountCents: total, participants: itemParticipants(next).map((userId) => ({ userId })) };
    }
    setConfirmError(null);
    setFields(next);
    recompute(next);
    return next;
  }

  function persistIfValid(next: AiDraftInput | null) {
    if (!next) return;
    try {
      buildDraftPreview(next);
    } catch {
      return;
    }
    void persistDraft(next);
  }

  function persistDraft(next: AiDraftInput | null): Promise<AiDraftPayload | null> {
    return draftSaver.save(next);
  }

  function closeDetails() {
    persistIfValid(fields);
    setEditingDetails(false);
  }

  async function pickFiles(list: FileList | null) {
    if (!list) return;
    const selected = Array.from(list);
    if (fileInput.current) fileInput.current.value = "";
    preparingFilesRef.current += 1;
    setPreparingFiles((count) => count + 1);
    try {
      for (const file of selected) {
        if (filesRef.current.length >= MAX_FILES) break;
        try {
          const prepared = await prepareReceiptImage(file);
          if (filesRef.current.length >= MAX_FILES) break;
          const next = [...filesRef.current, { key: newId(), file: prepared, previewUrl: URL.createObjectURL(prepared) }];
          filesRef.current = next;
          setFiles(next);
        } catch (error) {
          setNotice(error instanceof Error ? error.message : "That receipt image could not be prepared.");
        }
      }
    } finally {
      preparingFilesRef.current = Math.max(0, preparingFilesRef.current - 1);
      setPreparingFiles((count) => Math.max(0, count - 1));
    }
  }

  function removeFile(key: string) {
    const removed = filesRef.current.find((picked) => picked.key === key);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    const next = filesRef.current.filter((picked) => picked.key !== key);
    filesRef.current = next;
    setFiles(next);
  }

  function postSend(attempt: SendAttempt<PickedFile>) {
    return postChatAttempt<AiSendResponse, PickedFile>(
      groupId,
      attempt,
      todayStr(),
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      (label) => setThinkingStage(label)
    );
  }

  function applyRemaining(remaining: { text: string; files: PickedFile[]; removed: PickedFile[] }) {
    for (const picked of remaining.removed) URL.revokeObjectURL(picked.previewUrl);
    if (textRef.current !== remaining.text) {
      textRef.current = remaining.text;
      setText(remaining.text);
    }
    filesRef.current = remaining.files;
    setFiles(remaining.files);
  }

  function clearSentContent(attempt: SendAttempt<PickedFile>) {
    applyRemaining(settleComposer(attempt, textRef.current, filesRef.current));
  }

  function applyFreshChat(fresh: AiChatData) {
    setMessages(fresh.messages);
    setHasMore(fresh.hasMore);
    applyDraft(fresh.activeDraft);
  }

  function applySendResponse(response: AiSendResponse, attempt: SendAttempt<PickedFile>) {
    if (response.messages) {
      setMessages(response.messages);
      setHasMore(response.hasMore ?? false);
    } else {
      const additions = [response.userMessage, response.assistantMessage]
        .filter((message): message is AiMessage => Boolean(message));
      if (additions.length > 0) {
        setMessages((current) => {
          const existing = new Set((current ?? []).map((message) => message.id));
          return [...(current ?? []), ...additions.filter((message) => !existing.has(message.id))];
        });
      }
    }
    if (response.activeDraft !== undefined) applyDraft(response.activeDraft);
    pendingSend.current = null;
    clearSentContent(attempt);
  }

  const RECONCILE_POLLS = 2;
  const RECONCILE_DELAY_MS = 300;

  async function reconcileAttempt(
    attempt: SendAttempt<PickedFile>,
    polls: number,
    retryAfterMs = RECONCILE_DELAY_MS
  ): Promise<{ fresh: AiChatData; result: RequestReconcile<AiMessage> } | null> {
    setReconciling(true);
    try {
      let fresh: AiChatData;
      try {
        fresh = await apiCached<AiChatData>(path, true);
      } catch {
        return null;
      }
      let result = reconcileClientRequest(fresh.messages, attempt.clientRequestId);
      for (let index = 0; index < polls && (result.kind === "running" || result.kind === "absent"); index += 1) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(200, Math.min(retryAfterMs, 600))));
        try {
          fresh = await apiCached<AiChatData>(path, true);
        } catch {
          break;
        }
        result = reconcileClientRequest(fresh.messages, attempt.clientRequestId);
      }
      return { fresh, result };
    } finally {
      setReconciling(false);
    }
  }

  function restoreAttemptToComposer(attempt: SendAttempt<PickedFile>) {
    if (!textRef.current.trim() && attempt.body) {
      textRef.current = attempt.body;
      setText(attempt.body);
    }
    if (filesRef.current.length === 0 && attempt.files.length > 0) {
      filesRef.current = attempt.files;
      setFiles(attempt.files);
    }
  }

  async function handlePostFailure(err: unknown, attempt: SendAttempt<PickedFile>) {
    setInFlightAttempt(null);
    if (err instanceof ApiClientError && err.status === 409) {
      pendingSend.current = null;
      restoreAttemptToComposer(attempt);
      setSendNotice(conflictNotice(err.message));
      return;
    }
    const online = typeof navigator === "undefined" ? true : navigator.onLine;
    const kind = classifySendFailure(err, online);
    if (kind === "rejected") {
      pendingSend.current = null;
      restoreAttemptToComposer(attempt);
      setSendNotice(notSentNotice(err instanceof ApiClientError ? err.message : null));
      return;
    }
    setSendNotice(withResend(notConfirmedNotice(), attempt));
    const settled = await reconcileAttempt(attempt, RECONCILE_POLLS);
    if (!settled) {
      restoreAttemptToComposer(attempt);
      setSendNotice(withResend(notConfirmedNotice(), attempt));
      return;
    }
    if (settled.result.kind === "absent") {
      restoreAttemptToComposer(attempt);
      setSendNotice(withResend(notSentNotice(null, true), attempt));
      return;
    }
    applyFreshChat(settled.fresh);
    if (settled.result.kind === "answered") {
      pendingSend.current = null;
      clearSentContent(attempt);
      setSendNotice(null);
      return;
    }
    clearSentContent(attempt);
    setSendNotice(
      settled.result.kind === "running" ? waitingNotice() : withResend(unfinishedNotice(), attempt)
    );
  }

  async function postAttempt(attempt: SendAttempt<PickedFile>) {
    setSending(true);
    setSendNotice(null);
    setNotice(null);
    pendingSend.current = attempt;
    const online = typeof navigator === "undefined" ? true : navigator.onLine;
    if (!online) {
      setSendNotice(withResend(notSentNotice("You’re offline. Your message is still here; reconnect and retry.", true), attempt));
      setSending(false);
      return;
    }
    setInFlightAttempt(attempt);
    setThinkingStage(attempt.files.length > 0 ? "Reading receipt…" : "Thinking…");
    if (textRef.current.trim() === attempt.body) {
      textRef.current = "";
      setText("");
    }
    const attemptKeys = new Set(attempt.files.map((picked) => picked.key));
    if (attemptKeys.size > 0) {
      const remainingFiles = filesRef.current.filter((picked) => !attemptKeys.has(picked.key));
      filesRef.current = remainingFiles;
      setFiles(remainingFiles);
    }
    try {
      const response = await postSend(attempt);
      if (response.status === "pending" || response.status === "running") {
        setInFlightAttempt(null);
        setSendNotice(waitingNotice());
        clearSentContent(attempt);
        const settled = await reconcileAttempt(attempt, RECONCILE_POLLS, response.retryAfterMs);
        if (!settled) return;
        applyFreshChat(settled.fresh);
        if (settled.result.kind === "answered") {
          pendingSend.current = null;
          setSendNotice(null);
        } else if (settled.result.kind === "unfinished") {
          setSendNotice(withResend(unfinishedNotice(), attempt));
        } else {
          setSendNotice(waitingNotice());
        }
        return;
      }
      setInFlightAttempt(null);
      applySendResponse(response, attempt);
      for (const picked of attempt.files) URL.revokeObjectURL(picked.previewUrl);
      if (response.error) setNotice(response.error);
    } catch (err) {
      await handlePostFailure(err, attempt);
    } finally {
      setInFlightAttempt(null);
      setThinkingStage(null);
      setSending(false);
    }
  }

  async function send(event?: React.FormEvent) {
    event?.preventDefault();
    if (sendBusy.current) return;
    if (preparingFilesRef.current > 0) return;
    if (!textRef.current.trim() && filesRef.current.length === 0) return;
    sendBusy.current = true;
    setSending(true);
    try {
      const pending = pendingSend.current;
      if (pending) {
        const settled = await reconcileAttempt(pending, 1);
        if (!settled) {
          setSendNotice(withResend(notConfirmedNotice(), pending));
          return;
        }
        const visible = { text: textRef.current, files: [...filesRef.current] };
        const plan = planSendAfterPending(pending, visible, settled.result, newId);
        if (plan.kind === "blocked") return;
        if (settled.result.kind !== "absent") applyFreshChat(settled.fresh);
        if (plan.kind === "already-landed") {
          if (settled.result.kind === "answered") pendingSend.current = null;
          applyRemaining(plan.remaining);
          setSendNotice(noticeForReconcile(settled.result, pending));
          return;
        }
        applyRemaining(plan.remaining);
        pendingSend.current = plan.attempt;
        await postAttempt(plan.attempt);
        return;
      }
      const body = textRef.current.trim();
      const filesNow = [...filesRef.current];
      if (!body && filesNow.length === 0) return;
      const attempt: SendAttempt<PickedFile> = { clientRequestId: newId(), body, files: filesNow };
      pendingSend.current = attempt;
      await postAttempt(attempt);
    } finally {
      setSending(false);
      sendBusy.current = false;
    }
  }

  async function retrySend() {
    const attempt = pendingSend.current;
    if (!attempt || sendBusy.current) return;
    sendBusy.current = true;
    try {
      await postAttempt(attempt);
    } finally {
      sendBusy.current = false;
    }
  }

  function sendAsNew() {
    if (sendBusy.current) return;
    pendingSend.current = null;
    setSendNotice(null);
    void send();
  }

  async function retryUnfinishedMessage(message: AiMessage) {
    if (!message.clientRequestId || sendBusy.current) return;
    sendBusy.current = true;
    const files: PickedFile[] = [];
    try {
      for (const attachment of message.attachments) {
        const response = await fetch(`/api/groups/${groupId}/ai-chat/attachments/${attachment.id}`);
        if (!response.ok) throw new Error("attachment");
        const blob = await response.blob();
        files.push({
          key: `retry-${attachment.id}`,
          file: new File([blob], attachment.filename, { type: attachment.mime }),
          previewUrl: URL.createObjectURL(blob),
        });
      }
      const attempt: SendAttempt<PickedFile> = {
        clientRequestId: message.clientRequestId,
        body: message.body,
        files,
      };
      pendingSend.current = attempt;
      await postAttempt(attempt);
    } catch {
      setSendNotice({
        kind: "not_confirmed",
        title: "Could not retry this message.",
        message: "The attached photo could not be loaded. Try again.",
        action: null,
      });
    } finally {
      for (const picked of files) URL.revokeObjectURL(picked.previewUrl);
      sendBusy.current = false;
    }
  }

  async function loadEarlier() {
    const oldest = messages?.[0]?.id;
    if (!oldest || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      scrollAnchor.current = scroller.current?.scrollHeight ?? null;
      skipAutoScroll.current = true;
      const older = await api<{ messages: AiMessage[]; hasMore: boolean }>(
        `/api/groups/${groupId}/ai-chat?before=${oldest}`
      );
      setMessages((current) => {
        const existing = new Set((current ?? []).map((message) => message.id));
        return [...older.messages.filter((message) => !existing.has(message.id)), ...(current ?? [])];
      });
      setHasMore(older.hasMore);
    } catch (err) {
      skipAutoScroll.current = false;
      scrollAnchor.current = null;
      setNotice(err instanceof ApiClientError ? err.message : "Could not load earlier messages.");
    } finally {
      setLoadingEarlier(false);
    }
  }

  async function cancelPreview() {
    if (!activeDraft) return;
    try {
      await api(`/api/groups/${groupId}/ai-chat/draft/cancel`, { body: { draftId: activeDraft.id } });
      applyDraft(null);
      setEditingDetails(false);
      setNotice("Preview cancelled. Nothing was recorded.");
      await reloadFresh();
    } catch (err) {
      setDraftError(err instanceof ApiClientError ? err.message : "Could not cancel this preview.");
    }
  }

  function requestIdFor(draftId: number, revision: string): string {
    const key = `${draftId}:${revision}`;
    const existing = confirmIds.current.get(key);
    if (existing) return existing;
    const created = newId();
    confirmIds.current.set(key, created);
    return created;
  }

  async function confirmPreview() {
    if (!activeDraft || !fields || !preview || confirming) return;
    setConfirming(true);
    setConfirmError(null);
    setReceiptNotice(null);
    try {
      const saved = await draftSaver.save(fields);
      if (!saved) return;
      const response = await api<{
        ok: true;
        expenseId: number | null;
        idempotent: boolean;
        receipt?: { location: "private_chat"; messageId: number } | null;
      }>(
        `/api/groups/${groupId}/ai-chat/draft/confirm`,
        {
          body: {
            draftId: saved.id,
            confirmRequestId: requestIdFor(saved.id, saved.revision),
            revision: saved.revision,
          },
        }
      );
      setReceiptNotice(
        response.receipt?.location === "private_chat"
          ? { expenseId: response.expenseId, messageId: response.receipt.messageId }
          : null
      );
      applyDraft(null);
      setEditingDetails(false);
      toast(response.idempotent ? "That expense was already recorded." : "Expense recorded.", {
        tone: "success",
        action: { label: "Open group", href: `/groups/${groupId}` },
      });
      await refreshMessages();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        setConfirmError(null);
        setEditingDetails(false);
        setNotice(STALE_PREVIEW_MESSAGE);
        await reloadFresh();
      } else {
        setConfirmError(err instanceof ApiClientError ? err.message : "Could not record this expense.");
      }
    } finally {
      setConfirming(false);
    }
  }

  function resetToProposal() {
    if (!activeDraft?.proposal) return;
    const proposal = activeDraft.proposal;
    try {
      const nextPreview = buildDraftPreview(proposal);
      setFields(proposal);
      setPreview(nextPreview);
      setDraftError(null);
      setConfirmError(null);
      setAmountDrafts({});
      void persistDraft(proposal);
    } catch {
      setDraftError("The suggestion does not add up any more.");
    }
  }

  async function refreshMessages() {
    try {
      const fresh = await apiCached<AiChatData>(path, true);
      setMessages(fresh.messages);
    } catch {}
  }

  const shareRows = useMemo(
    () => (preview ? [...preview.computedShares].sort((a, b) => b.shareCents - a.shareCents) : []),
    [preview]
  );
  const proposal = activeDraft?.proposal ?? null;
  const isEdited = fields
    ? proposal
      ? !draftContentEquals(fields, proposal)
      : activeDraft?.edited === true
    : false;
  const changes = fields && proposal && isEdited ? draftChanges(fields, proposal, members, data?.categories ?? []) : [];
  const receiptShownInEvent = receiptNotice !== null && (messages ?? []).some(
    (message) =>
      message.event?.receipt?.location === "private_chat" &&
      message.event.expenseId === receiptNotice.expenseId
  );
  const receiptShownInProposal = receiptNotice !== null && (messages ?? []).some(
    (message) => message.proposal?.saved?.expenseId === receiptNotice.expenseId
  );

  function toggleParticipant(userId: number) {
    if (!fields) return;
    const present = fields.participants.some((participant) => participant.userId === userId);
    if (present) {
      if (fields.participants.length <= 1) return;
      persistIfValid(editDraft({ participants: fields.participants.filter((participant) => participant.userId !== userId) }));
    } else {
      persistIfValid(editDraft({ participants: [...fields.participants, { userId }] }));
    }
  }

  function setParticipantValue(userId: number, raw: string) {
    if (!fields) return;
    const numeric = raw.trim() === "" ? undefined : Number(raw);
    editDraft({
      participants: fields.participants.map((participant) =>
        participant.userId === userId
          ? numeric === undefined || !Number.isFinite(numeric)
            ? { userId }
            : { userId, value: numeric }
          : participant
      ),
    });
  }

  function toggleItemParticipant(index: number, userId: number) {
    if (!fields || !fields.items) return;
    const items = fields.items.map((item, position) => {
      if (position !== index) return item;
      const has = item.participantIds.includes(userId);
      const participantIds = has ? item.participantIds.filter((id) => id !== userId) : [...item.participantIds, userId];
      return { ...item, participantIds: participantIds.length ? participantIds : [userId] };
    });
    persistIfValid(editDraft({ items }));
  }

  if (!data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <Header groupName={groupName} onBack={onBack} />
        {error ? (
          <div className="px-4 py-6">
            <ChatActionError title="Could not load AI chat." message={error} onRetry={() => void reloadFresh()} />
          </div>
        ) : (
          <div className="space-y-3 p-4" role="status">
            <span className="sr-only">Loading AI chat…</span>
            {[...Array(4)].map((_, index) => <div key={index} className="skeleton h-12 w-full" />)}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header groupName={groupName} onBack={onBack} />
      <div
        ref={scroller}
        className="min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3 sm:px-4"
        onPointerDown={keepComposerFocusOnLinkPress}
        onMouseDown={keepComposerFocusOnLinkPress}
        onClick={(event) => {
          refocusComposerAfterLinkActivation(event, () => {
            composer.current?.focus({ preventScroll: true });
          });
        }}
      >
        {hasMore && (
          <div className="flex justify-center">
            <Button type="button" size="sm" variant="secondary" className={CHAT_ACTION_FOCUS} busy={loadingEarlier} onClick={() => void loadEarlier()}>
              Load earlier messages
            </Button>
          </div>
        )}
        {messages === null ? (
          <div className="space-y-3" role="status">
            <span className="sr-only">Loading messages…</span>
            {[...Array(3)].map((_, index) => <div key={index} className="skeleton h-10 w-2/3" />)}
          </div>
        ) : messages.length === 0 && !inFlightAttempt ? (
          <div className="px-2 py-8 text-center">
            <Sparkles className="mx-auto h-6 w-6 text-accent" aria-hidden />
            <p className="mt-2 text-row font-medium">Describe an expense or attach a receipt</p>
            <p className="mt-1 text-body text-ink-faint">
              Try &ldquo;Dinner was $62.40, Ada paid, split between the four of us&rdquo; and review the preview before anything is recorded.
            </p>
            <p className="mt-1 text-body text-ink-faint">
              You can also ask who you owe across your groups.
            </p>
          </div>
        ) : (
          <>
          {messages.map((message) => {
            if (message.event?.type === "expense_confirmed") {
              const receiptMessageId = message.event.receipt?.location === "private_chat"
                ? message.event.receipt.messageId
                : null;
              return (
                <div key={message.id} id={messageAnchorId(message.id)} className="flex justify-start">
                  <RecordedExpenseCard
                    title={message.event.title}
                    amountCents={message.event.amountCents}
                    currency={message.event.currency}
                    href={message.event.href}
                    createdAt={message.createdAt}
                    receiptMessageId={receiptMessageId}
                  />
                </div>
              );
            }
            return (
              <div key={message.id} id={messageAnchorId(message.id)} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[85%] min-w-0 ${message.role === "user" ? "text-right" : ""}`}>
                  {message.role === "assistant" && message.proposal ? (
                    <ProposalMessage
                      body={message.body}
                      proposal={message.proposal}
                      activeDraftId={activeDraft?.id ?? null}
                      check={message.check}
                      currentGroupId={groupId}
                      links={message.links}
                      receiptMessageId={
                        receiptNotice &&
                        !receiptShownInEvent &&
                        message.proposal.saved?.expenseId === receiptNotice.expenseId
                          ? receiptNotice.messageId
                          : message.proposal.saved?.receipt?.location === "private_chat"
                            ? message.proposal.saved.receipt.messageId
                            : null
                      }
                    />
                  ) : (
                    <div
                      className={`inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-left text-row ${
                        message.role === "user"
                          ? "rounded-br-md bg-accent text-on-accent"
                          : isErrorMessage(message.status)
                            ? "rounded-bl-md border border-line bg-danger-soft text-danger"
                            : "rounded-bl-md bg-subtle text-ink"
                      }`}
                    >
                      {message.role === "assistant" ? <AnswerBody body={message.body} links={message.links} note={message.check?.answer?.note} /> : message.body}
                    </div>
                  )}
                  {message.attachments.length > 0 && (
                    <div className={`mt-1 flex flex-wrap gap-1.5 ${message.role === "user" ? "justify-end" : ""}`}>
                      {message.attachments.map((attachment) => (
                        <a
                          key={attachment.id}
                          href={`/api/groups/${groupId}/ai-chat/attachments/${attachment.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block overflow-hidden rounded-lg border border-line focus-visible:outline-none focus-visible:ring-(length:--focus-ring) focus-visible:ring-accent"
                        >
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img
                            src={`/api/groups/${groupId}/ai-chat/attachments/${attachment.id}`}
                            alt={attachment.filename}
                            className="h-16 w-16 object-cover"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                  {((message.links ?? []).length > 0 || (message.sourceCount ?? 0) > 0) && (
                    <RecordLinks
                      links={message.links ?? []}
                      currentGroupId={groupId}
                      align={message.role === "user" ? "end" : "start"}
                      groupId={groupId}
                      messageId={message.id}
                      sourceCount={message.sourceCount ?? null}
                      contributorSourceCount={message.contributorSourceCount ?? null}
                      contextSourceCount={message.contextSourceCount ?? null}
                    />
                  )}
                  {message.role === "assistant" && !message.proposal && message.check && checkHasContent(message.check) && (
                    <CheckedFacts key={`${message.id}:${message.check.status}`} check={message.check} currentGroupId={groupId} />
                  )}
                  <p className="mt-0.5 text-meta text-ink-faint">{timeText(message.createdAt)}</p>
                  {message.role === "user" && message.requestState === "running" && (
                    <p role="status" className="mt-0.5 text-meta text-ink-faint">Sent. Waiting for the reply.</p>
                  )}
                  {message.role === "user" && message.requestState === "unfinished" && (
                    <div className="mt-0.5 flex items-center justify-end gap-2">
                      <p className="text-meta text-ink-faint">The reply didn’t finish.</p>
                      <button
                        type="button"
                        className={`rounded-lg px-1 text-meta font-medium text-accent ${CHAT_ACTION_FOCUS}`}
                        onClick={() => void retryUnfinishedMessage(message)}
                      >
                        Retry
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          {inFlightAttempt && !messages.some((message) => message.role === "user" && message.clientRequestId === inFlightAttempt.clientRequestId) && (
            <div className="flex justify-end" data-testid="ai-optimistic-message">
              <div className="max-w-[85%] min-w-0 text-right">
                <div className="inline-block max-w-full whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-accent px-3.5 py-2 text-left text-row text-on-accent opacity-90">
                  {inFlightAttempt.files.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-1.5">
                      {inFlightAttempt.files.map((picked) => (
                        /* eslint-disable-next-line @next/next/no-img-element */
                        <img
                          key={picked.key}
                          src={picked.previewUrl}
                          alt={picked.file.name}
                          className="max-h-32 max-w-36 rounded-lg object-cover"
                        />
                      ))}
                    </div>
                  )}
                  <p>{inFlightAttempt.body || "Receipt attached"}</p>
                </div>
                <p className="mt-0.5 text-meta text-ink-faint">Sending…</p>
              </div>
            </div>
          )}
          {sending && (
            <div className="flex justify-start" role="status" aria-live="polite" data-testid="ai-thinking-indicator">
              <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-md bg-subtle px-3.5 py-2 text-body text-ink-soft">
                <Sparkles className="h-4 w-4 shrink-0 animate-pulse text-accent" aria-hidden />
                <span>{thinkingStage ?? (inFlightAttempt?.files.length ? "Reading receipt…" : "Thinking…")}</span>
              </div>
            </div>
          )}
          {receiptNotice && !receiptShownInEvent && !receiptShownInProposal && (
            <div className="flex justify-start">
              <div className="w-full max-w-[85%] rounded-xl border border-line bg-card p-2.5">
                <p className="flex items-center gap-1.5 text-meta font-semibold text-accent">
                  <Check className="h-4 w-4 shrink-0" aria-hidden /> Expense recorded
                </p>
                <ReceiptLocationNote messageId={receiptNotice.messageId} />
              </div>
            </div>
          )}
          </>
        )}
      </div>

      {activeDraft && fields && (
        <div className="border-t border-line px-3 py-2 sm:px-4">
          <Card className="p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-section font-semibold">Expense preview</p>
              <Chip tone="accent">Not recorded yet</Chip>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5">
              <Chip tone={isEdited ? "neutral" : "accent"}>{isEdited ? "Edited by you" : "Suggested by assistant"}</Chip>
            </div>
            <dl className="mt-2 space-y-0.5 text-body">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="shrink-0 text-ink-soft">Title</dt>
                <dd className="min-w-0 break-words text-right font-medium">{fields.title || "Untitled"}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="shrink-0 text-ink-soft">Amount</dt>
                <dd className="shrink-0 font-medium"><Money cents={fields.amountCents} currency={fields.currency} /></dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="shrink-0 text-ink-soft">Paid by</dt>
                <dd className="min-w-0 break-words text-right font-medium">{shareName(members, fields.payerId)}</dd>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <dt className="shrink-0 text-ink-soft">Date</dt>
                <dd className="shrink-0 font-medium">{dateText(fields.date)}</dd>
              </div>
            </dl>
            <div className="mt-2 rounded-lg bg-subtle p-2">
              <p className="text-meta font-medium text-ink-soft">Each person&rsquo;s share</p>
              <ul className="mt-0.5 grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-2">
                {shareRows.map((share) => (
                  <li key={share.userId} className="flex items-center justify-between gap-2 text-body">
                    <span className="min-w-0 truncate">{shareName(members, share.userId)}</span>
                    <Money cents={share.shareCents} currency={fields.currency} className="shrink-0 font-medium" />
                  </li>
                ))}
              </ul>
              {preview?.roundingSummary && (
                <p className="mt-1 text-meta text-ink-faint">
                  {preview.roundingSummary.note}
                  {" "}
                  Extra: {preview.roundingSummary.recipients
                    .map((recipient) => shareName(members, recipient.userId))
                    .join(", ")}
                  .
                </p>
              )}
            </div>
            {isEdited && changes.length > 0 && (
              <div className="mt-2">
                <p className="text-meta font-medium text-ink-soft">Changes from suggestion</p>
                <ul className="mt-0.5 space-y-0.5">
                  {changes.map((change, index) => (
                    <li key={index} className="break-words text-meta text-ink-soft">{change}</li>
                  ))}
                </ul>
              </div>
            )}
            {draftError && <div className="mt-2"><ChatActionError title="Check the preview." message={draftError} onRetry={() => void persistDraft(fields)} /></div>}
            {confirmError && (
              <div className="mt-2">
                <ChatActionError title="Expense not recorded." message={confirmError} onRetry={() => void confirmPreview()} />
              </div>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {isEdited && proposal && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={`mr-auto ${CHAT_ACTION_FOCUS}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={resetToProposal}
                >
                  Reset to suggestion
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className={`${isEdited && proposal ? "" : "ml-auto"} ${CHAT_ACTION_FOCUS}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setEditingDetails(true)}
              >
                Edit details
              </Button>
            </div>
            <div className="mt-2 flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                className={CHAT_ACTION_FOCUS}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void cancelPreview()}
              >
                Cancel
              </Button>
              <Button
                type="button"
                className={`min-w-0 flex-1 sm:flex-none ${CHAT_ACTION_FOCUS}`}
                busy={confirming}
                disabled={!preview || preview.totalCents <= 0 || !!draftError}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void confirmPreview()}
              >
                <Check className="h-4 w-4 shrink-0" /> Confirm &amp; record expense
              </Button>
            </div>
          </Card>
        </div>
      )}

      {activeDraft && fields && (
        <Modal
          open={editingDetails}
          onClose={closeDetails}
          title="Edit details"
          footer={
            <>
              <Button
                type="button"
                variant="ghost"
                className={CHAT_ACTION_FOCUS}
                onMouseDown={(event) => event.preventDefault()}
                onClick={closeDetails}
              >
                Done
              </Button>
              <Button
                type="button"
                className={CHAT_ACTION_FOCUS}
                busy={confirming}
                disabled={!preview || preview.totalCents <= 0 || !!draftError}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void confirmPreview()}
              >
                <Check className="h-4 w-4 shrink-0" /> Confirm &amp; record expense
              </Button>
            </>
          }
        >
          <div className="mb-3">
            <div className="flex flex-wrap items-center gap-2">
              <Chip tone={isEdited ? "neutral" : "accent"}>{isEdited ? "Edited by you" : "Suggested by assistant"}</Chip>
              {isEdited && proposal && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={`ml-auto ${CHAT_ACTION_FOCUS}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={resetToProposal}
                >
                  Reset to suggestion
                </Button>
              )}
            </div>
            {isEdited && changes.length > 0 && (
              <div className="mt-1.5">
                <p className="text-meta font-medium text-ink-soft">Changes from suggestion</p>
                <ul className="mt-0.5 space-y-0.5">
                  {changes.map((change, index) => (
                    <li key={index} className="break-words text-meta text-ink-soft">{change}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Title</span>
              <Input
                value={fields.title}
                maxLength={120}
                onChange={(event) => editDraft({ title: event.target.value })}
                onBlur={() => void persistDraft(fields)}
              />
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Amount</span>
              <Input
                value={amountValue("total", fields.amountCents, fields.currency)}
                inputMode="decimal"
                readOnly={fields.splitMethod === "itemized"}
                onChange={(event) =>
                  changeAmount("total", event.target.value, (cents) => {
                    if (fields.splitMethod !== "itemized") editDraft({ amountCents: cents });
                  })
                }
                onBlur={() => {
                  commitAmount("total");
                  void persistDraft(fields);
                }}
              />
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Currency</span>
              <Select
                value={fields.currency}
                onChange={(event) => {
                  setAmountDrafts({});
                  editDraft({ currency: event.target.value });
                }}
                onBlur={() => void persistDraft(fields)}
              >
                {CURRENCIES.map((currency) => <option key={currency} value={currency}>{currency}</option>)}
              </Select>
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Date</span>
              <Input
                type="date"
                value={fields.date}
                onChange={(event) => editDraft({ date: event.target.value })}
                onBlur={() => void persistDraft(fields)}
              />
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Paid by</span>
              <Select
                value={String(fields.payerId)}
                onChange={(event) => editDraft({ payerId: Number(event.target.value) })}
                onBlur={() => void persistDraft(fields)}
              >
                {members.map((member) => <option key={member.id} value={member.id}>{member.displayName}</option>)}
              </Select>
            </label>
            <label className="block min-w-0">
              <span className="mb-1 block text-body font-medium text-ink-soft">Split</span>
              <Select
                value={fields.splitMethod}
                onChange={(event) => {
                  const splitMethod = event.target.value as AiDraftInput["splitMethod"];
                  editDraft({
                    splitMethod,
                    participants: fields.participants.map((participant) => ({ userId: participant.userId })),
                    ...(splitMethod === "itemized"
                      ? { items: fields.items?.length ? fields.items : [defaultItem(fields.participants)] }
                      : {}),
                  });
                }}
                onBlur={() => void persistDraft(fields)}
              >
                <option value="equal">Equally</option>
                <option value="exact">Exact amounts</option>
                <option value="percentage">Percentages</option>
                <option value="shares">Shares</option>
                <option value="itemized">By item</option>
              </Select>
            </label>
            <label className="block min-w-0 sm:col-span-2">
              <span className="mb-1 block text-body font-medium text-ink-soft">Category</span>
              <Select
                value={fields.categoryId === null ? "" : String(fields.categoryId)}
                onChange={(event) => editDraft({ categoryId: event.target.value ? Number(event.target.value) : null })}
                onBlur={() => void persistDraft(fields)}
              >
                <option value="">No category</option>
                {(data.categories ?? []).map((category) => (
                  <option key={category.id} value={category.id}>{category.name}</option>
                ))}
              </Select>
            </label>
          </div>

          {fields.splitMethod !== "itemized" ? (
            <div className="mt-3">
              <p className="mb-1 text-body font-medium text-ink-soft">Participants</p>
              <div className="space-y-1.5">
                {members.map((member) => {
                  const participant = fields.participants.find((row) => row.userId === member.id);
                  return (
                    <div key={member.id} className="flex min-w-0 items-center gap-2">
                      <label className="flex min-w-0 flex-1 items-center gap-2 py-1">
                        <input
                          type="checkbox"
                          checked={!!participant}
                          onChange={() => toggleParticipant(member.id)}
                          className="h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                        />
                        <span className="truncate text-row">{member.displayName}</span>
                      </label>
                      {participant && fields.splitMethod === "exact" && (
                        <Input
                          aria-label={`Exact amount for ${member.displayName}`}
                          inputMode="decimal"
                          className="w-24 shrink-0"
                          value={amountValue(`p${member.id}`, participant.value ?? 0, fields.currency)}
                          onChange={(event) =>
                            changeNonNegativeAmount(`p${member.id}`, event.target.value, (cents) =>
                              setParticipantValue(member.id, String(cents))
                            )
                          }
                          onBlur={() => {
                            commitAmount(`p${member.id}`);
                            void persistDraft(fields);
                          }}
                        />
                      )}
                      {participant && (fields.splitMethod === "percentage" || fields.splitMethod === "shares") && (
                        <Input
                          aria-label={`${fields.splitMethod === "percentage" ? "Percentage" : "Shares"} for ${member.displayName}`}
                          inputMode="decimal"
                          className="w-20 shrink-0"
                          value={participant.value === undefined ? "" : String(participant.value)}
                          onChange={(event) => setParticipantValue(member.id, event.target.value)}
                          onBlur={() => void persistDraft(fields)}
                        />
                      )}
                      {participant && preview && (
                        <span className="w-20 shrink-0 text-right text-body text-ink-faint">
                          <Money
                            cents={preview.computedShares.find((share) => share.userId === member.id)?.shareCents ?? 0}
                            currency={fields.currency}
                          />
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              <p className="text-body font-medium text-ink-soft">Items</p>
              {(fields.items ?? []).map((item, index) => (
                <div key={index} className="rounded-lg border border-line p-2">
                  <div className="grid grid-cols-[minmax(0,1fr)_6.5rem_auto] items-center gap-2">
                    <Input
                      aria-label={`Item ${index + 1} name`}
                      value={item.name}
                      className="min-w-0"
                      onChange={(event) =>
                        editDraft({
                          items: (fields.items ?? []).map((row, position) =>
                            position === index ? { ...row, name: event.target.value } : row
                          ),
                        })
                      }
                      onBlur={() => void persistDraft(fields)}
                    />
                    <Input
                      aria-label={`Item ${index + 1} amount`}
                      inputMode="decimal"
                      className="w-24 shrink-0"
                      value={amountValue(`i${index}`, item.amountCents, fields.currency)}
                      onChange={(event) =>
                        changeNonNegativeAmount(`i${index}`, event.target.value, (cents) =>
                          editDraft({
                            items: (fields.items ?? []).map((row, position) =>
                              position === index ? { ...row, amountCents: cents } : row
                            ),
                          })
                        )
                      }
                      onBlur={() => {
                        commitAmount(`i${index}`);
                        void persistDraft(fields);
                      }}
                    />
                    <IconButton
                      size="sm"
                      label={`Remove item ${index + 1}`}
                      variant="danger"
                      className={CHAT_ACTION_FOCUS}
                      onClick={() => persistIfValid(editDraft({ items: (fields.items ?? []).filter((_, position) => position !== index) }))}
                    >
                      <X className="h-4 w-4" />
                    </IconButton>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {members.map((member) => (
                      <button
                        key={member.id}
                        type="button"
                        onClick={() => toggleItemParticipant(index, member.id)}
                        className={`min-h-[var(--control-h-sm)] rounded-full border px-2.5 text-body ${CHAT_ACTION_FOCUS} ${
                          item.participantIds.includes(member.id)
                            ? "border-accent bg-accent-soft text-accent-dark"
                            : "border-line text-ink-soft hover:bg-subtle"
                        }`}
                      >
                        {member.displayName}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className={CHAT_ACTION_FOCUS}
                  onClick={() => persistIfValid(editDraft({ items: [...(fields.items ?? []), defaultItem(fields.participants)] }))}
                >
                  Add item
                </Button>
                <label className="flex items-center gap-1.5 text-body text-ink-soft">
                  Tax
                  <Input
                    aria-label="Tax"
                    inputMode="decimal"
                    className="w-24"
                    value={amountValue("tax", fields.itemizedTaxCents ?? 0, fields.currency)}
                    onChange={(event) =>
                      changeNonNegativeAmount("tax", event.target.value, (cents) => editDraft({ itemizedTaxCents: cents }))
                    }
                    onBlur={() => {
                      commitAmount("tax");
                      void persistDraft(fields);
                    }}
                  />
                </label>
                <label className="flex items-center gap-1.5 text-body text-ink-soft">
                  Tip
                  <Input
                    aria-label="Tip"
                    inputMode="decimal"
                    className="w-24"
                    value={amountValue("tip", fields.itemizedTipCents ?? 0, fields.currency)}
                    onChange={(event) =>
                      changeNonNegativeAmount("tip", event.target.value, (cents) => editDraft({ itemizedTipCents: cents }))
                    }
                    onBlur={() => {
                      commitAmount("tip");
                      void persistDraft(fields);
                    }}
                  />
                </label>
              </div>
            </div>
          )}

          <div className="mt-3 rounded-lg bg-subtle p-2.5">
            <p className="mb-1 text-body font-semibold">Shares</p>
            <ul className="space-y-1">
              {shareRows.map((share) => (
                <li key={share.userId} className="flex items-center justify-between gap-2 text-body">
                  <span className="min-w-0 truncate">{shareName(members, share.userId)}</span>
                  <Money cents={share.shareCents} currency={fields.currency} className="shrink-0 font-medium" />
                </li>
              ))}
            </ul>
            {preview?.roundingSummary && (
              <p className="mt-1.5 text-meta text-ink-faint">
                {preview.roundingSummary.note}
                {" "}
                Extra: {preview.roundingSummary.recipients
                  .map((recipient) => shareName(members, recipient.userId))
                  .join(", ")}
                .
              </p>
            )}
          </div>

          {draftError && <div className="mt-2"><ChatActionError title="Check the preview." message={draftError} onRetry={() => void persistDraft(fields)} /></div>}
          {confirmError && (
            <div className="mt-2">
              <ChatActionError title="Expense not recorded." message={confirmError} onRetry={() => void confirmPreview()} />
            </div>
          )}
        </Modal>
      )}

      {notice && (
        <div className="px-3 pb-1 sm:px-4">
          <p role="status" className="rounded-lg bg-subtle px-3 py-1.5 text-body text-ink-soft">{notice}</p>
        </div>
      )}
      {sendNotice && (
        <div className="px-3 pb-1 sm:px-4">
          <SendFailureNotice notice={sendNotice} onRetry={() => void retrySend()} onSendNew={sendAsNew} />
        </div>
      )}
      {sending && reconciling && (
        <div className="px-3 pb-1 sm:px-4">
          <p role="status" className="rounded-lg bg-subtle px-3 py-1.5 text-body text-ink-soft">
            Checking whether your message was sent…
          </p>
        </div>
      )}

      <form onSubmit={send} className="border-t border-line px-3 py-1.5 sm:px-4">
        {files.length > 0 && (
          <div className="mb-1.5 flex flex-wrap gap-1.5">
            {files.map((picked) => (
              <span key={picked.key} className="relative inline-flex items-center gap-1.5 rounded-lg border border-line bg-subtle p-1 pr-1.5">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={picked.previewUrl} alt={picked.file.name} className="h-10 w-10 rounded object-cover" />
                <span className="max-w-32 truncate text-meta text-ink-soft">{picked.file.name}</span>
                <IconButton size="sm" label={`Remove ${picked.file.name}`} className={CHAT_ACTION_FOCUS} onClick={() => removeFile(picked.key)}>
                  <X className="h-3.5 w-3.5" />
                </IconButton>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-end gap-2">
          <input
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif,image/heic,image/heif"
            multiple
            className="hidden"
            onChange={(event) => void pickFiles(event.target.files)}
          />
          <IconButton
            label="Attach receipt image"
            className={CHAT_ACTION_FOCUS}
            onClick={() => fileInput.current?.click()}
            disabled={files.length >= MAX_FILES || sending || preparingFiles > 0}
          >
            <ImagePlus className="h-5 w-5" />
          </IconButton>
          <textarea
            ref={composer}
            value={text}
            onChange={(event) => {
              textRef.current = event.target.value;
              setText(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
            placeholder="Ask or add"
            aria-label="Message"
            enterKeyHint="send"
            rows={1}
            maxLength={4000}
            className="chat-composer-input min-h-[var(--control-h)] w-full min-w-0 flex-1 resize-none overflow-y-auto rounded-lg border border-line-strong bg-card px-3 py-2 text-row text-ink placeholder:text-ink-faint transition-colors focus:border-accent focus:outline-none focus:ring-(length:--focus-ring) focus:ring-accent"
          />
          <button
            type="submit"
            disabled={sending || preparingFiles > 0 || (!text.trim() && files.length === 0)}
            aria-label="Send"
            onMouseDown={(event) => event.preventDefault()}
            className={`flex h-[var(--control-h)] w-[var(--control-h)] shrink-0 items-center justify-center rounded-lg bg-accent text-on-accent transition-colors hover:bg-accent-dark disabled:opacity-40 ${CHAT_ACTION_FOCUS}`}
          >
            <SendHorizonal className="h-4.5 w-4.5" />
          </button>
        </div>
      </form>
    </div>
  );
}

function Header({ groupName, onBack }: { groupName: string; onBack?: () => void }) {
  return (
    <div className="border-b border-line py-1 pl-1 pr-2 lg:pl-3">
      <div className="flex items-center gap-2">
        {onBack && (
          <IconButton onClick={onBack} label="Back to all chats" className={`lg:hidden ${CHAT_ACTION_FOCUS}`}>
            <ArrowLeft className="h-5 w-5" />
          </IconButton>
        )}
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-dark">
          <Sparkles className="h-4 w-4" />
        </span>
        <p className="min-w-0 flex-1 truncate text-row font-semibold">{groupName ? `AI Chat · ${groupName}` : "AI Chat"}</p>
      </div>
      <p className="mt-0.5 text-meta text-ink-faint">Private to you · reads your records · only drafts expenses you confirm</p>
    </div>
  );
}

export function AiAssistantHeader({ groupName }: { groupName?: string | null }) {
  const name = groupName?.trim();
  const title = name ? `${name} Assistant` : "Assistant";
  return (
    <div className="flex items-center gap-2.5 border-b border-line py-2 pl-1 pr-3 lg:pl-4">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent-soft text-accent">
        <Sparkles className="h-5 w-5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-section font-bold tracking-tight text-ink">{title}</p>
        <p className="break-words text-balance text-meta text-ink-faint">
          {name ? "Ask about expenses, balances, or plans. Private to you." : "Ask about expenses, balances, or plans."}
        </p>
      </div>
    </div>
  );
}
