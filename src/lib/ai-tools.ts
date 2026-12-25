import { z } from "zod";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { NeonQueryFunctionInTransaction, NeonQueryInTransaction } from "@neondatabase/serverless";
import { sql } from "./db";
import { likeEscape } from "./api";
import { friendObligations, type FriendObligation } from "./balances";
import { activityActionText, activityChanges } from "./activity";
import { DomainError } from "./errors";
import { computeCanonicalDebtTrace } from "./ai-debt-explanation";
import { cancelDraftById, loadActiveDraft, parseDraftInput, saveActiveDraft } from "./ai-expense-chat";
import { buildDraftPreview, computeDraftShares } from "./ai-expense-draft";
import { fmtMoney, simplifyDebts } from "./money";
import {
  collectRefs,
  parseRef,
  refHref,
  refInfo,
  resolveStoredSourceRefs,
  scanSourceRefs,
  sourceRefsAccessible,
  sourceRefKey,
  storedLinkRef,
  type RefInfo,
  type SourceRef,
} from "./ai-answer-links";
import type { RouterToolDefinition } from "./ai-router";
import {
  aggregateSubject,
  balanceSubject,
  dedupeSubjects,
  duplicateRecordKeys,
  paymentSubject,
  person as evidencePerson,
  recordDuplicateKey,
  recordSubject,
  renderFactAspect,
  sanitizeAnswerNote,
  subjectKey,
  type EvidenceContribution,
  type EvidencePerson,
  type EvidenceShare,
  type EvidenceSubject,
  type FactAspect,
  type FactSelection,
} from "./ai-evidence";
import { viewerDate, viewerDateTime, viewerTimeZone } from "./viewer-time";

export interface ToolContext {
  viewerId: number;
  groupId: number;
  groupName: string;
  groupCurrency: string;
  conversationId: number;
  memberIds: Set<number>;
  memberNames: Map<number, string>;
  memberUsernames?: Map<number, string>;
  categoryIds: Set<number>;
  timeZone: string;
  userText?: string;
  currentMessage?: string;
  receiptNotes?: string[];
  attemptToken?: string | null;
  recheckAccess: () => Promise<void>;
  getTurnSourceRefs: () => SourceRef[];
  signal?: AbortSignal;
  searchState?: { pages: number };
  readSubjects?: EvidenceSubject[];
  composedAnswer?: {
    note: string;
    facts: { subjectId: string; text: string }[];
    hiddenCount: number;
    subjectIds: string[];
  };
}

export interface SearchCoverage {
  signature: string;
  query: string;
  kind: string;
  total: number;
  covered: number;
  exhaustive: boolean;
}

export interface ToolOutcome {
  ok: boolean;
  result: unknown;
  refs: RefInfo[];
  rowCount: number;
  error: string | null;
  subjects?: EvidenceSubject[];
  coverage?: SearchCoverage;
}

export class ToolInputError extends Error {}

export const MAX_SEARCH_PAGES_PER_TURN = 6;
const SEARCH_TOKEN_KEY = randomBytes(32);

const searchSchema = z.object({
  query: z.string().trim().max(200).optional(),
  kind: z.enum([
    "all", "expense", "payment", "adjustment", "group", "person",
    "message", "comment", "receipt", "recurring", "unit", "activity", "notification", "nudge",
    "friend_request",
  ]).default("all"),
  groupId: z.number().int().positive().optional(),
  personId: z.number().int().positive().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  minAmountCents: z.number().int().nonnegative().optional(),
  maxAmountCents: z.number().int().nonnegative().optional(),
  currency: z.string().trim().min(1).max(8).optional(),
  limit: z.number().int().min(1).max(50).default(50),
  after: z.string().trim().max(120).optional(),
});

const summarizeSchema = z.object({
  query: z.string().trim().max(200).optional(),
  kind: z.enum(["all", "expense", "payment"]).default("all"),
  groupId: z.number().int().positive().optional(),
  personId: z.number().int().positive().optional(),
  payerId: z.number().int().positive().optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  minAmountCents: z.number().int().nonnegative().optional(),
  maxAmountCents: z.number().int().nonnegative().optional(),
  currency: z.string().trim().min(1).max(8).optional(),
  measure: z.enum(["total_spend", "your_share", "paid_by"]),
});

const recordSchema = z.object({
  ref: z.string().trim().min(3).max(80),
});

const balancesSchema = z.object({});

const ledgerSchema = z.object({
  personId: z.number().int().positive(),
  groupId: z.number().int().positive().nullable().optional(),
});

const participantSchema = z.object({
  userId: z.number().int().positive(),
  value: z.number().nonnegative().optional(),
});

const itemSchema = z.object({
  name: z.string().trim().min(1).max(120),
  amountCents: z.number().int().nonnegative(),
  participantIds: z.array(z.number().int().positive()).min(1),
});

const draftSchema = z.object({
  title: z.string().trim().min(1).max(120),
  amountCents: z.number().int().positive().max(100_000_000_000),
  currency: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  payerId: z.number().int().positive(),
  categoryId: z.number().int().positive().nullable().optional(),
  notes: z.string().max(2000).optional(),
  splitMethod: z.enum(["equal", "exact", "percentage", "shares", "itemized"]),
  participants: z.array(participantSchema).min(1),
  items: z.array(itemSchema).optional(),
  itemizedTaxCents: z.number().int().nonnegative().optional(),
  itemizedTipCents: z.number().int().nonnegative().optional(),
  separateFrom: z.number().int().positive().optional(),
  sources: z.object({
    title: z.enum(["user", "receipt", "draft"]).optional(),
    payer: z.enum(["user", "receipt", "draft"]).optional(),
    participants: z.enum(["user", "receipt", "draft"]).optional(),
  }).optional(),
});

const hypotheticalPaymentSchema = z.object({
  groupId: z.number().int().positive().optional(),
  fromUserId: z.number().int().positive(),
  toUserId: z.number().int().positive(),
  amountCents: z.number().int().positive(),
});

const whatIfSchema = z.object({
  groupId: z.number().int().positive().optional(),
  exclude: z.array(z.string().trim().regex(/^(payment|expense|adjustment):\d+$/)).max(20).optional(),
  payments: z.array(hypotheticalPaymentSchema).max(20).optional(),
  expenses: z.array(draftSchema.extend({ groupId: z.number().int().positive().optional() })).max(10).optional(),
});

const composeAnswerSchema = z.object({
  note: z.string().trim().max(2_000).optional(),
  facts: z.array(z.object({
    subject: z.string().trim().min(1).max(120),
    aspect: z.enum(["total", "payer", "participants", "share", "balance", "aggregate", "reason", "detail"]),
    personId: z.number().int().positive().optional(),
    direction: z.enum(["you_owe", "owes_you", "settled"]).optional(),
    hypothetical: z.boolean().optional(),
  })).min(1).max(12),
});

const TOOL_SCHEMAS: Record<string, z.ZodType> = {
  search_records: searchSchema,
  summarize_records: summarizeSchema,
  get_record: recordSchema,
  get_balances: balancesSchema,
  explain_ledger: ledgerSchema,
  what_if: whatIfSchema,
  propose_expense_draft: draftSchema,
  compose_answer: composeAnswerSchema,
};

export const TOOL_DEFINITIONS: RouterToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "search_records",
      description: "Search everything the signed-in user can read: expenses, payments, group-balance adjustments, groups, people, group and direct messages, expense comments and receipts, recurring expenses, units, activity, notifications, received nudges and the caller's own pending friend requests. Returns capped results with stable refs, a total match count and a short after continuation token.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Free text over titles, notes, item names, comment and message bodies, filenames, unit and category names, activity and notification text, and names." },
          kind: { type: "string", enum: ["all", "expense", "payment", "adjustment", "group", "person", "message", "comment", "receipt", "recurring", "unit", "activity", "notification", "nudge", "friend_request"] },
          groupId: { type: "integer", description: "Only records in this group the user can read." },
          personId: { type: "integer", description: "Only records involving this person." },
          from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
          to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
          minAmountCents: { type: "integer" },
          maxAmountCents: { type: "integer" },
          currency: { type: "string", description: "Only records in this currency code, such as USD." },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          after: { type: "string", description: "Short continuation token from a previous search page (for example expense:512@2026-12-04). Use it unchanged with the same filters." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "summarize_records",
      description: "Exact totals over every matching expense and payment the signed-in user can read, grouped by currency and never converted between currencies. The same filters as search_records, limited to money records. measure total_spend sums full expense and payment amounts; measure your_share sums the caller's share of each expense and payments the caller made or received; measure paid_by attributes expense payer rows to payers, with per-payer totals, expense counts, expense refs, rank within each currency and an explicit tied flag. Use paid_by for who paid, who paid most or least, and how much a person paid. payerId restricts paid_by to expenses that person paid.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Free text over titles, notes, item names, comment and message bodies, filenames, unit and category names, and names." },
          kind: { type: "string", enum: ["all", "expense", "payment"] },
          groupId: { type: "integer", description: "Only records in this group the user can read." },
          personId: { type: "integer", description: "Only records involving this person." },
          payerId: { type: "integer", description: "With measure paid_by, only expenses this person paid." },
          from: { type: "string", description: "Inclusive start date, YYYY-MM-DD." },
          to: { type: "string", description: "Inclusive end date, YYYY-MM-DD." },
          minAmountCents: { type: "integer" },
          maxAmountCents: { type: "integer" },
          currency: { type: "string", description: "Only records in this currency code." },
          measure: { type: "string", enum: ["total_spend", "your_share", "paid_by"], description: "Required. total_spend sums full amounts; your_share sums the caller's share of expenses and payments the caller made or received; paid_by sums expense payer rows per payer, currency by currency." },
        },
        required: ["measure"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_record",
      description: "Fetch one record by ref: expense (all shares, items, tax, tip, comments, edits, receipt filenames), payment, adjustment, group (members and nets), person (shared groups), message, comment, receipt metadata, recurring expense, unit, activity, notification, nudge or friend request.",
      parameters: {
        type: "object",
        properties: {
          ref: { type: "string", description: "A ref such as expense:123, payment:45, adjustment:6, group:7, person:8, message:9, comment:10, recurring:11, unit:12, activity:13 or notification:14." },
        },
        required: ["ref"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_balances",
      description: "The signed-in user's balances: everyone they owe and who owes them, per group and per currency, plus their net in each group. Matches the Balances page.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "explain_ledger",
      description: "Trace the ledger between the signed-in user and one person in one group or across all their shared groups: simplified transfer, contributing expenses, payments, adjustments, netting and the viewer's own group net.",
      parameters: {
        type: "object",
        properties: {
          personId: { type: "integer" },
          groupId: { type: "integer", description: "Omit to trace every shared group." },
        },
        required: ["personId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "what_if",
      description: "Model hypothetical payments, expenses and exclusions of existing records in groups the signed-in user can read. Read-only: applies them in memory, re-simplifies each group and returns every before/after obligation for the viewer with record links. Never writes.",
      parameters: {
        type: "object",
        properties: {
          groupId: { type: "integer", description: "Default group for entries without their own groupId." },
          exclude: {
            type: "array",
            description: "Existing readable records to leave out, such as payment:123 or expense:45.",
            items: { type: "string" },
          },
          payments: {
            type: "array",
            items: {
              type: "object",
              properties: {
                groupId: { type: "integer" },
                fromUserId: { type: "integer" },
                toUserId: { type: "integer" },
                amountCents: { type: "integer" },
              },
              required: ["fromUserId", "toUserId", "amountCents"],
            },
          },
          expenses: {
            type: "array",
            items: {
              type: "object",
              properties: {
                groupId: { type: "integer" },
                title: { type: "string" },
                amountCents: { type: "integer" },
                currency: { type: "string" },
                date: { type: "string" },
                payerId: { type: "integer" },
                categoryId: { type: ["integer", "null"] },
                notes: { type: "string" },
                splitMethod: { type: "string", enum: ["equal", "exact", "percentage", "shares", "itemized"] },
                participants: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { userId: { type: "integer" }, value: { type: "number" } },
                    required: ["userId"],
                  },
                },
                items: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      amountCents: { type: "integer" },
                      participantIds: { type: "array", items: { type: "integer" } },
                    },
                    required: ["name", "amountCents", "participantIds"],
                  },
                },
                itemizedTaxCents: { type: "integer" },
                itemizedTipCents: { type: "integer" },
              },
              required: ["title", "amountCents", "currency", "date", "payerId", "splitMethod", "participants"],
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "propose_expense_draft",
      description: "Propose or replace the single active editable expense draft for this chat's group. Never records an expense; the user must confirm the preview.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          amountCents: { type: "integer" },
          currency: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD." },
          payerId: { type: "integer" },
          categoryId: { type: ["integer", "null"] },
          notes: { type: "string" },
          splitMethod: { type: "string", enum: ["equal", "exact", "percentage", "shares", "itemized"] },
          participants: {
            type: "array",
            items: {
              type: "object",
              properties: { userId: { type: "integer" }, value: { type: "number" } },
              required: ["userId"],
            },
          },
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                amountCents: { type: "integer" },
                participantIds: { type: "array", items: { type: "integer" } },
              },
              required: ["name", "amountCents", "participantIds"],
            },
          },
          itemizedTaxCents: { type: "integer" },
          itemizedTipCents: { type: "integer" },
          separateFrom: { type: "integer", description: "Id of an already recorded expense the user says is a different expense with the same amount, date and payer." },
          sources: {
            type: "object",
            description: "Where each essential came from: the user's words in this thread, an existing receipt, or the active draft being edited. Omit only when the user text supports it.",
            properties: {
              title: { type: "string", enum: ["user", "receipt", "draft"] },
              payer: { type: "string", enum: ["user", "receipt", "draft"] },
              participants: { type: "string", enum: ["user", "receipt", "draft"] },
            },
          },
        },
        required: ["title", "amountCents", "currency", "date", "payerId", "splitMethod", "participants"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "compose_answer",
      description: "Build the answer from this turn's typed ledger facts. Select each subject and the exact aspect to state; declare any direction, person or share so the server can check it. The server writes the sentences.",
      parameters: {
        type: "object",
        properties: {
          note: { type: "string", description: "Optional nonmonetary note from the assistant, shown separately from ledger facts." },
          facts: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                subject: { type: "string", description: "Subject id or record ref returned by a tool this turn." },
                aspect: { type: "string", enum: ["total", "payer", "participants", "share", "balance", "aggregate", "reason", "detail"], description: "Use detail for authorized nonfinancial record text such as a comment, message or notes." },
                personId: { type: "integer", description: "For share, whose share; defaults to you. For balance, defaults to the balance person." },
                direction: { type: "string", enum: ["you_owe", "owes_you", "settled"], description: "For balance, defaults to the subject's current direction." },
                hypothetical: { type: "boolean", description: "For balance, defaults to the subject's current or what-if state." },
              },
              required: ["subject", "aspect"],
            },
          },
        },
        required: ["facts"],
      },
    },
  },
];

export function validateToolArgs(name: string, raw: string): unknown {
  const schema = TOOL_SCHEMAS[name];
  if (!schema) throw new ToolInputError(`Unknown tool: ${name}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    throw new ToolInputError("Tool arguments were not valid JSON.");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new ToolInputError(result.error.issues.map((issue) => issue.message).join("; "));
  }
  return result.data;
}

interface SearchHit {
  ref: string;
  kind: string;
  label: string;
  href: string;
  recordId: number;
  groupId: number | null;
  date: string | null;
  sortId: number;
  payload: Record<string, unknown>;
}

interface SearchCursorPos {
  date: string | null;
  id: number;
}


interface SearchPage {
  hits: SearchHit[];
  refs: RefInfo[];
  total: number;
}

const KIND_RANK: Record<string, number> = {
  expense: 0,
  payment: 1,
  adjustment: 2,
  group: 3,
  person: 4,
  message: 5,
  comment: 6,
  receipt: 7,
  recurring: 8,
  unit: 9,
  activity: 10,
  notification: 11,
  nudge: 12,
  friend_request: 13,
};

function filtersHash(args: z.infer<typeof searchSchema>, timeZone: string): string {
  return createHash("sha256").update(JSON.stringify({
    query: args.query ?? null,
    kind: args.kind,
    groupId: args.groupId ?? null,
    personId: args.personId ?? null,
    from: args.from ?? null,
    to: args.to ?? null,
    minAmountCents: args.minAmountCents ?? null,
    maxAmountCents: args.maxAmountCents ?? null,
    currency: args.currency ?? null,
    timeZone,
  })).digest("hex").slice(0, 16);
}


interface AfterToken {
  kind: string;
  date: string | null;
  rank: number | null;
  id: number;
  covered: number;
  total: number | null;
}

function searchTokenSignature(args: {
  kind: string;
  date: string | null;
  rank: number | null;
  id: number;
  covered: number;
  total: number;
  hash: string;
}): string {
  return createHmac("sha256", SEARCH_TOKEN_KEY)
    .update(JSON.stringify([args.kind, args.date, args.rank, args.id, args.covered, args.total, args.hash]))
    .digest("hex")
    .slice(0, 16);
}

function encodeAfter(args: {
  kind: string;
  date: string | null;
  rank: number | null;
  id: number;
  covered: number;
  total: number;
  hash: string;
}): string {
  const date = args.date ?? "-";
  const tail = `${args.hash.slice(0, 8)}+${args.covered}:${args.total}`;
  const signature = searchTokenSignature({
    kind: args.kind,
    date: args.date,
    rank: args.rank,
    id: args.id,
    covered: args.covered,
    total: args.total,
    hash: args.hash.slice(0, 8),
  });
  if (args.kind === "all" && args.rank !== null) {
    return `all@${date}~${args.rank}~${args.id}~${tail}~${signature}`;
  }
  return `${args.kind}:${args.id}@${date}~${tail}~${signature}`;
}

function decodeAfter(raw: string, args: z.infer<typeof searchSchema>, timeZone: string): AfterToken {
  let kind = "";
  let date: string | null = null;
  let rank: number | null = null;
  let id = 0;
  const segments = raw.split("~");
  if (segments.length < 3) throw new ToolInputError("The search continuation is not valid.");
  const signature = segments.pop() as string;
  const tail = segments.pop() as string;
  const head = segments.join("~");
  if (!/^[0-9a-f]{16}$/.test(signature)) throw new ToolInputError("The search continuation is not valid.");
  if (head.startsWith("all@")) {
    if (args.kind !== "all") throw new ToolInputError("The search continuation does not match these filters. Start a new search.");
    kind = "all";
    const parts = head.slice(4).split("~");
    if (parts.length !== 3) throw new ToolInputError("The search continuation is not valid.");
    date = parts[0] === "-" ? null : parts[0];
    rank = Number(parts[1]);
    id = Number(parts[2]);
  } else {
    const match = /^([a-z_]+):(\d+)@(-|\d{4}-\d{2}-\d{2})$/.exec(head);
    if (!match) throw new ToolInputError("The search continuation is not valid.");
    kind = match[1];
    id = Number(match[2]);
    date = match[3] === "-" ? null : match[3];
    if (args.kind !== kind) throw new ToolInputError("The search continuation does not match these filters. Start a new search.");
  }
  const tailMatch = /^([0-9a-f]{8})\+(\d+):(\d+)$/.exec(tail);
  if (!tailMatch) throw new ToolInputError("The search continuation is not valid.");
  if (!Number.isSafeInteger(id) || id <= 0) throw new ToolInputError("The search continuation is not valid.");
  if (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ToolInputError("The search continuation is not valid.");
  if (tailMatch[1] !== filtersHash(args, timeZone).slice(0, 8)) {
    throw new ToolInputError("The search continuation does not match these filters. Start a new search.");
  }
  const covered = Number(tailMatch[2]);
  const total = Number(tailMatch[3]);
  if (!Number.isSafeInteger(covered) || covered < 0 || !Number.isSafeInteger(total) || total < 0) {
    throw new ToolInputError("The search continuation is not valid.");
  }
  if (kind !== "all" && date === null && kind !== "group" && kind !== "person") {
    throw new ToolInputError("The search continuation is not valid.");
  }
  if (kind === "all" && date === null && rank !== null &&
    rank !== (KIND_RANK.group ?? 3) && rank !== (KIND_RANK.person ?? 4)) {
    throw new ToolInputError("The search continuation is not valid.");
  }
  if (signature !== searchTokenSignature({
    kind: kind || "all",
    date,
    rank,
    id,
    covered,
    total,
    hash: tailMatch[1],
  })) {
    throw new ToolInputError("The search continuation does not match these filters. Start a new search.");
  }
  return { kind: kind || "all", date, rank, id, covered, total };
}

function positionsFromAfter(
  token: AfterToken,
  kinds: z.infer<typeof searchSchema>["kind"][]
): Map<string, SearchCursorPos | "done" | null> {
  const positions = new Map<string, SearchCursorPos | "done" | null>();
  if (token.kind !== "all") {
    for (const kind of kinds) {
      positions.set(kind, kind === token.kind ? { date: token.date, id: token.id } : "done");
    }
    return positions;
  }
  const rank = token.rank ?? 0;
  for (const kind of kinds) {
    const kindRank = KIND_RANK[kind] ?? 9;
    const nullDated = kind === "group" || kind === "person";
    if (token.date !== null) {
      if (nullDated) {
        positions.set(kind, { date: null, id: Number.MAX_SAFE_INTEGER });
      } else if (kindRank > rank) {
        positions.set(kind, { date: token.date, id: Number.MAX_SAFE_INTEGER });
      } else if (kindRank === rank) {
        positions.set(kind, { date: token.date, id: token.id });
      } else {
        positions.set(kind, { date: token.date, id: 0 });
      }
      continue;
    }
    if (!nullDated) {
      positions.set(kind, "done");
    } else if (kindRank > rank) {
      positions.set(kind, { date: null, id: Number.MAX_SAFE_INTEGER });
    } else if (kindRank === rank) {
      positions.set(kind, { date: null, id: token.id });
    } else {
      positions.set(kind, "done");
    }
  }
  return positions;
}

function compareHits(left: SearchHit, right: SearchHit): number {
  if (left.date !== right.date) {
    if (left.date === null) return 1;
    if (right.date === null) return -1;
    return left.date < right.date ? 1 : -1;
  }
  const rank = (KIND_RANK[left.kind] ?? 9) - (KIND_RANK[right.kind] ?? 9);
  if (rank !== 0) return rank;
  return right.sortId - left.sortId;
}

function shortDate(date: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const parsed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!parsed) return date;
  return `${months[Number(parsed[2]) - 1] ?? parsed[2]} ${Number(parsed[3])}`;
}

function paymentLabel(args: {
  viewerId: number;
  payerId: number;
  recipientId: number;
  payerName: string;
  recipientName: string;
  date: string;
}): string {
  const outgoing = args.payerId === args.viewerId;
  const counterparty = outgoing ? args.recipientName : args.payerName;
  return `Payment ${outgoing ? "to" : "from"} ${counterparty} (${shortDate(args.date)})`;
}

function toHits(raw: Record<string, unknown>[]): SearchPage {
  const hits: SearchHit[] = [];
  const refs: RefInfo[] = [];
  const total = raw.length > 0 && raw[0].total_count !== undefined
    ? Number(raw[0].total_count)
    : raw.length;
  for (const row of raw) {
    const kind = String(row.kind) as RefInfo["kind"];
    const id = Number(row.recordId);
    const groupId = row.groupId === null || row.groupId === undefined ? null : Number(row.groupId);
    const info = refInfo(
      kind,
      id,
      String(row.label),
      groupId,
      kind === "payment" && groupId === null ? Number(row.paymentCounterpartyId) : undefined,
      row.groupName === null || row.groupName === undefined ? null : String(row.groupName),
      {
        expenseId: row.expenseId === undefined || row.expenseId === null ? null : Number(row.expenseId),
        friendId: row.friendId === undefined || row.friendId === null ? null : Number(row.friendId),
      }
    );
    if (typeof row.title === "string") info.title = row.title;
    if (typeof row.name === "string") info.name = row.name;
    if (typeof row.body === "string") info.body = row.body;
    hits.push({
      ref: info.ref,
      kind: info.kind,
      label: info.label,
      href: info.href,
      recordId: id,
      groupId: info.groupId,
      date: row.date === null || row.date === undefined ? null : String(row.date),
      sortId: id,
      payload: row,
    });
    refs.push(info);
  }
  return { hits, refs, total: Number.isFinite(total) ? total : hits.length };
}

interface SqlFilter {
  text: string;
  values: unknown[];
}

function sqlFilterBuilder(): { values: unknown[]; param: (value: unknown) => string } {
  const values: unknown[] = [];
  return {
    values,
    param: (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    },
  };
}

function buildParameterizedQuery(
  tx: NeonQueryFunctionInTransaction<false, false>,
  text: string,
  values: unknown[]
): NeonQueryInTransaction {
  const numbers = [...text.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const highest = numbers.reduce((max, value) => Math.max(max, value), 0);
  const params = Array.from({ length: highest }, (_, index) => values[index]);
  const query = (tx as unknown as { query?: (queryText: string, queryParams: unknown[]) => NeonQueryInTransaction }).query;
  if (typeof query === "function") return query(text, params);
  const tagged = Object.assign([text], { raw: [text] }) as unknown as TemplateStringsArray;
  return (tx as unknown as (template: TemplateStringsArray, ...args: unknown[]) => NeonQueryInTransaction)(tagged, ...params);
}

async function runQuery<T extends Record<string, unknown>>(text: string, values: unknown[]): Promise<T[]> {
  const rows = await (buildParameterizedQuery(sql, text, values) as unknown as Promise<T[]>);
  return rows ?? [];
}

interface PlannedQuery<T> {
  query: (tx: NeonQueryFunctionInTransaction<false, false>) => NeonQueryInTransaction;
  map: (rows: Record<string, unknown>[]) => T;
}

async function executePlannedReads<T>(plans: PlannedQuery<T>[]): Promise<T[]> {
  if (plans.length === 0) return [];
  if (plans.length === 1) {
    const rows = (await (plans[0].query(sql) as unknown as Promise<Record<string, unknown>[]>)) ?? [];
    return [plans[0].map(rows)];
  }
  const results = await sql.transaction(
    (tx) => plans.map((plan) => plan.query(tx)),
    { readOnly: true }
  ) as Record<string, unknown>[][];
  return plans.map((plan, index) => plan.map(results[index] ?? []));
}

function expenseFilter(
  ctx: ToolContext,
  args: z.infer<typeof searchSchema>,
  cursor: SearchCursorPos | null,
  payerOnly = false
): SqlFilter {
  const { values, param } = sqlFilterBuilder();
  const text = likeEscape(args.query ?? null);
  const query = param(text);
  const groupId = param(args.groupId ?? null);
  const personId = param(args.personId ?? null);
  const from = param(args.from ?? null);
  const to = param(args.to ?? null);
  const minAmount = param(args.minAmountCents ?? null);
  const maxAmount = param(args.maxAmountCents ?? null);
  const currency = param(args.currency ?? null);
  const viewer = param(ctx.viewerId);
  const clauses = [
    `(${query}::text IS NULL OR e.title ILIKE '%' || ${query} || '%' ESCAPE '\\'
      OR e.notes ILIKE '%' || ${query} || '%' ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM expense_items ei WHERE ei.expense_id = e.id AND ei.name ILIKE '%' || ${query} || '%' ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM expense_comments ec WHERE ec.expense_id = e.id AND ec.body ILIKE '%' || ${query} || '%' ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM group_units gu WHERE gu.id = e.unit_id AND gu.name ILIKE '%' || ${query} || '%' ESCAPE '\\')
      OR EXISTS (SELECT 1 FROM categories c WHERE c.id = e.category_id AND c.name ILIKE '%' || ${query} || '%' ESCAPE '\\'))`,
    `(${groupId}::bigint IS NULL OR e.group_id = ${groupId})`,
    payerOnly
      ? `(${personId}::bigint IS NULL OR e.payer_id = ${personId})`
      : `(${personId}::bigint IS NULL OR e.payer_id = ${personId}
      OR EXISTS (SELECT 1 FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${personId}))`,
    `(${from}::date IS NULL OR e.expense_date >= ${from}::date)`,
    `(${to}::date IS NULL OR e.expense_date <= ${to}::date)`,
    `(${minAmount}::bigint IS NULL OR e.amount_cents >= ${minAmount})`,
    `(${maxAmount}::bigint IS NULL OR e.amount_cents <= ${maxAmount})`,
    `(${currency}::text IS NULL OR e.currency = ${currency})`,
    `EXISTS (SELECT 1 FROM group_members me WHERE me.group_id = e.group_id AND me.user_id = ${viewer})`,
  ];
  if (cursor === null) {
    clauses.push("TRUE");
  } else {
    const date = param(cursor.date);
    const id = param(cursor.id);
    clauses.push(`(e.expense_date < ${date}::date OR (e.expense_date = ${date}::date AND e.id < ${id}))`);
  }
  return { text: clauses.join(" AND "), values };
}

function paymentFilter(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): SqlFilter {
  const { values, param } = sqlFilterBuilder();
  const text = likeEscape(args.query ?? null);
  const query = param(text);
  const groupId = param(args.groupId ?? null);
  const personId = param(args.personId ?? null);
  const from = param(args.from ?? null);
  const to = param(args.to ?? null);
  const minAmount = param(args.minAmountCents ?? null);
  const maxAmount = param(args.maxAmountCents ?? null);
  const currency = param(args.currency ?? null);
  const viewer = param(ctx.viewerId);
  const clauses = [
    `(((s.group_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = s.group_id AND gm.user_id = ${viewer}
      ))
      OR (s.group_id IS NULL AND (s.payer_id = ${viewer} OR s.recipient_id = ${viewer}))))`,
    `(${query}::text IS NULL OR s.note ILIKE '%' || ${query} || '%' ESCAPE '\\'
      OR p.display_name ILIKE '%' || ${query} || '%' ESCAPE '\\'
      OR r.display_name ILIKE '%' || ${query} || '%' ESCAPE '\\')`,
    `(${groupId}::bigint IS NULL OR s.group_id = ${groupId})`,
    `(${personId}::bigint IS NULL OR s.payer_id = ${personId} OR s.recipient_id = ${personId})`,
    `(${from}::date IS NULL OR s.settled_date >= ${from}::date)`,
    `(${to}::date IS NULL OR s.settled_date <= ${to}::date)`,
    `(${minAmount}::bigint IS NULL OR s.amount_cents >= ${minAmount})`,
    `(${maxAmount}::bigint IS NULL OR s.amount_cents <= ${maxAmount})`,
    `(${currency}::text IS NULL OR s.currency = ${currency})`,
  ];
  if (cursor === null) {
    clauses.push("TRUE");
  } else {
    const date = param(cursor.date);
    const id = param(cursor.id);
    clauses.push(`(s.settled_date < ${date}::date OR (s.settled_date = ${date}::date AND s.id < ${id}))`);
  }
  return { text: clauses.join(" AND "), values };
}

function planSearchExpenses(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const raw = args.query ?? null;
  const filter = expenseFilter(ctx, args, cursor);
  const rawParam = filter.values.length + 1;
  const limit = filter.values.length + 2;
  const text = `
    SELECT e.id, e.group_id, g.name AS group_name, e.title, e.amount_cents, e.currency,
      COUNT(*) OVER() AS total_count,
      e.converted_cents, to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.payer_id,
      p.display_name AS payer_name, e.split_method, e.notes,
      COALESCE((
        SELECT jsonb_agg(entry ORDER BY ord)
        FROM (
          SELECT 1 AS ord, jsonb_build_object('field', 'title', 'id', e.id, 'snippet', left(e.title, 120)) AS entry
          WHERE $1::text IS NOT NULL AND e.title ILIKE '%' || $1 || '%' ESCAPE '\\'
          UNION ALL
          SELECT 2, jsonb_build_object('field', 'notes', 'id', e.id,
            'snippet', substring(e.notes from greatest(1, position(lower($${rawParam}::text) in lower(e.notes)) - 30) for 90))
          WHERE $1::text IS NOT NULL AND e.notes ILIKE '%' || $1 || '%' ESCAPE '\\'
          UNION ALL
          SELECT 3, jsonb_build_object('field', 'item', 'id', ei.id,
            'snippet', substring(ei.name from greatest(1, position(lower($${rawParam}::text) in lower(ei.name)) - 30) for 90))
          FROM expense_items ei
          WHERE ei.expense_id = e.id AND ei.name ILIKE '%' || $1 || '%' ESCAPE '\\'
          UNION ALL
          SELECT 4, jsonb_build_object('field', 'comment', 'id', ec.id,
            'snippet', substring(ec.body from greatest(1, position(lower($${rawParam}::text) in lower(ec.body)) - 30) for 90))
          FROM expense_comments ec
          WHERE ec.expense_id = e.id AND ec.body ILIKE '%' || $1 || '%' ESCAPE '\\'
          UNION ALL
          SELECT 5, jsonb_build_object('field', 'unit', 'id', gu.id, 'snippet', left(gu.name, 90))
          FROM group_units gu
          WHERE gu.id = e.unit_id AND gu.name ILIKE '%' || $1 || '%' ESCAPE '\\'
          UNION ALL
          SELECT 6, jsonb_build_object('field', 'category', 'id', c.id, 'snippet', left(c.name, 90))
          FROM categories c
          WHERE c.id = e.category_id AND c.name ILIKE '%' || $1 || '%' ESCAPE '\\'
        ) matches
      ), '[]'::jsonb) AS matched
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    JOIN users p ON p.id = e.payer_id
    WHERE ${filter.text}
    ORDER BY e.expense_date DESC NULLS LAST, e.id DESC
    LIMIT $${limit}`;
  const values = [...filter.values, raw, args.limit + 1];
  return {
    query: (tx) => buildParameterizedQuery(tx, text, values),
    map: (rows) => toHits(rows.map((row) => ({
      kind: "expense",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.group_id),
      label: `${row.title} (${row.date})`,
      date: row.date,
      title: row.title,
      amountCents: Number(row.amount_cents),
      currency: row.currency,
      convertedCents: Number(row.converted_cents),
      groupName: row.group_name,
      payerId: Number(row.payer_id),
      payerName: row.payer_name,
      splitMethod: row.split_method,
      notes: String(row.notes ?? "").slice(0, 400),
      matched: row.matched ?? [],
    }))),
  };
}

function planSearchPayments(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const filter = paymentFilter(ctx, args, cursor);
  const limit = filter.values.length + 1;
  const text = `
    SELECT s.id, s.group_id, g.name AS group_name, s.payer_id, p.display_name AS payer_name,
      COUNT(*) OVER() AS total_count,
      s.recipient_id, r.display_name AS recipient_name, s.amount_cents, s.currency,
      s.converted_cents, to_char(s.settled_date, 'YYYY-MM-DD') AS date, s.note
    FROM settlements s
    LEFT JOIN groups g ON g.id = s.group_id
    JOIN users p ON p.id = s.payer_id
    JOIN users r ON r.id = s.recipient_id
    WHERE ${filter.text}
    ORDER BY s.settled_date DESC NULLS LAST, s.id DESC
    LIMIT $${limit}`;
  const values = [...filter.values, args.limit + 1];
  return {
    query: (tx) => buildParameterizedQuery(tx, text, values),
    map: (rows) => toHits(rows.map((row) => ({
      kind: "payment",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: row.group_id === null ? null : Number(row.group_id),
      label: paymentLabel({
        viewerId: ctx.viewerId,
        payerId: Number(row.payer_id),
        recipientId: Number(row.recipient_id),
        payerName: String(row.payer_name),
        recipientName: String(row.recipient_name),
        date: String(row.date),
      }),
      paymentCounterpartyId: Number(row.payer_id) === ctx.viewerId ? Number(row.recipient_id) : Number(row.payer_id),
      date: row.date,
      payerId: Number(row.payer_id),
      payerName: row.payer_name,
      recipientId: Number(row.recipient_id),
      recipientName: row.recipient_name,
      amountCents: Number(row.amount_cents),
      currency: row.currency,
      convertedCents: Number(row.converted_cents),
      groupName: row.group_name ?? null,
      note: String(row.note ?? "").slice(0, 400),
    }))),
  };
}

function planSearchAdjustments(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT go.id, go.group_id, g.name AS group_name, go.title, go.amount_cents, g.currency,
        COUNT(*) OVER() AS total_count,
        to_char(go.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('side', goa.side, 'userId', goa.user_id, 'shareCents', goa.share_cents, 'name', u.display_name))
          FROM group_obligation_allocations goa JOIN users u ON u.id = goa.user_id
          WHERE goa.obligation_id = go.id
        ), '[]'::jsonb) AS allocations
      FROM group_obligations go
      JOIN groups g ON g.id = go.group_id
      JOIN group_members me ON me.group_id = go.group_id AND me.user_id = ${ctx.viewerId}
      WHERE (${text}::text IS NULL OR go.title ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR go.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_obligation_allocations goa
          WHERE goa.obligation_id = go.id AND goa.user_id = ${args.personId ?? null}
        ))
        AND (${args.from ?? null}::date IS NULL OR (go.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (go.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (${args.minAmountCents ?? null}::bigint IS NULL OR go.amount_cents >= ${args.minAmountCents ?? null})
        AND (${args.maxAmountCents ?? null}::bigint IS NULL OR go.amount_cents <= ${args.maxAmountCents ?? null})
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND go.created_at IS NULL AND go.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (go.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((go.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND go.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (go.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, go.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "adjustment",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.group_id),
      label: `Adjustment: ${row.title}`,
      date: viewerDate(row.date, timeZone),
      title: row.title,
      amountCents: Number(row.amount_cents),
      currency: row.currency,
      groupName: row.group_name,
      allocations: row.allocations,
    }))),
  };
}

function planSearchGroups(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  return {
    query: (tx) => tx`
      SELECT g.id, g.name, g.currency,
        COUNT(*) OVER() AS total_count
      FROM groups g
      JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ${ctx.viewerId}
      WHERE (${text}::text IS NULL OR g.name ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR g.id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_members them WHERE them.group_id = g.id AND them.user_id = ${args.personId ?? null}
        ))
        AND (${cursor === null ? 1 : 0} = 1 OR g.id < ${cursor?.id ?? 0})
      ORDER BY g.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "group",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.id),
      label: String(row.name),
      date: null,
      name: row.name,
      currency: row.currency,
    }))),
  };
}

function planSearchPeople(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  return {
    query: (tx) => tx`
      SELECT u.id, u.display_name, u.username,
        COUNT(*) OVER() AS total_count
      FROM users u
      WHERE u.id <> ${ctx.viewerId} AND u.deleted_at IS NULL
        AND (${text}::text IS NULL OR u.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR u.username ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (
          EXISTS (
            SELECT 1 FROM group_members mine
            JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = u.id
            WHERE mine.user_id = ${ctx.viewerId}
          )
          OR EXISTS (
            SELECT 1 FROM friendships f
            WHERE f.user_a = LEAST(${ctx.viewerId}, u.id) AND f.user_b = GREATEST(${ctx.viewerId}, u.id)
          )
        )
        AND (${args.groupId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_members me WHERE me.group_id = ${args.groupId ?? null} AND me.user_id = ${ctx.viewerId}
        ))
        AND (${args.groupId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = ${args.groupId ?? null} AND gm.user_id = u.id
        ))
        AND (${args.personId ?? null}::bigint IS NULL OR u.id = ${args.personId ?? null})
        AND (${cursor === null ? 1 : 0} = 1 OR u.id < ${cursor?.id ?? 0})
      ORDER BY u.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "person",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: null,
      label: String(row.display_name),
      date: null,
      name: row.display_name,
      username: row.username,
    }))),
  };
}

function planSearchMessages(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT m.id, m.channel, m.group_id, g.name AS group_name, m.sender_id, s.display_name AS sender_name,
        COUNT(*) OVER() AS total_count,
        left(m.body, 400) AS body, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date,
        CASE WHEN m.channel = 'dm' THEN CASE WHEN m.dm_a = ${ctx.viewerId} THEN m.dm_b ELSE m.dm_a END END AS friend_id,
        other.display_name AS friend_name
      FROM messages m
      JOIN users s ON s.id = m.sender_id
      LEFT JOIN groups g ON g.id = m.group_id
      LEFT JOIN users other ON other.id = CASE WHEN m.channel = 'dm'
        THEN CASE WHEN m.dm_a = ${ctx.viewerId} THEN m.dm_b ELSE m.dm_a END END
      WHERE (
          (m.channel = 'group' AND EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ${ctx.viewerId}
          ))
          OR (m.channel = 'dm' AND (m.dm_a = ${ctx.viewerId} OR m.dm_b = ${ctx.viewerId})
            AND EXISTS (SELECT 1 FROM friendships f WHERE f.user_a = m.dm_a AND f.user_b = m.dm_b))
        )
        AND (${text}::text IS NULL OR m.body ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR s.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR m.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR m.sender_id = ${args.personId ?? null}
          OR (m.channel = 'dm' AND (m.dm_a = ${args.personId ?? null} OR m.dm_b = ${args.personId ?? null})))
        AND (${args.from ?? null}::date IS NULL OR (m.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (m.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND m.created_at IS NULL AND m.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (m.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((m.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND m.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (m.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, m.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const groupId = row.group_id === null ? null : Number(row.group_id);
      const date = viewerDate(row.date, timeZone);
      const label = groupId !== null
        ? `Message in ${row.group_name} (${shortDate(String(date ?? ""))})`
        : `Message with ${row.friend_name} (${shortDate(String(date ?? ""))})`;
      return {
        kind: "message",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId,
        label,
        date,
        channel: row.channel,
        senderId: Number(row.sender_id),
        senderName: row.sender_name,
        body: row.body,
        untrusted: true,
        friendId: row.friend_id === null ? null : Number(row.friend_id),
        friendName: row.friend_name ?? null,
        groupName: row.group_name ?? null,
      };
    })),
  };
}

function planSearchComments(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT c.id, c.expense_id, e.title AS expense_title, e.group_id, g.name AS group_name,
        COUNT(*) OVER() AS total_count,
        c.author_id, u.display_name AS author_name, left(c.body, 400) AS body,
        to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM expense_comments c
      JOIN expenses e ON e.id = c.expense_id
      JOIN groups g ON g.id = e.group_id
      JOIN users u ON u.id = c.author_id
      JOIN group_members me ON me.group_id = e.group_id AND me.user_id = ${ctx.viewerId}
      WHERE (${text}::text IS NULL OR c.body ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR u.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR e.title ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR e.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR c.author_id = ${args.personId ?? null}
          OR EXISTS (SELECT 1 FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${args.personId ?? null}))
        AND (${args.from ?? null}::date IS NULL OR (c.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (c.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND c.created_at IS NULL AND c.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (c.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((c.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND c.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (c.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, c.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const date = viewerDate(row.date, timeZone);
      return {
        kind: "comment",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId: Number(row.group_id),
        label: `Comment on ${row.expense_title} (${shortDate(String(date ?? ""))})`,
        date,
        expenseId: Number(row.expense_id),
        expenseTitle: row.expense_title,
        authorId: Number(row.author_id),
        authorName: row.author_name,
        body: row.body,
        untrusted: true,
        groupName: row.group_name,
      };
    })),
  };
}

function planSearchReceipts(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT a.id, a.expense_id, e.title AS expense_title, e.group_id, g.name AS group_name,
        COUNT(*) OVER() AS total_count,
        a.filename, a.mime, length(a.data) AS size_bytes, to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM attachments a
      JOIN expenses e ON e.id = a.expense_id
      JOIN groups g ON g.id = e.group_id
      JOIN group_members me ON me.group_id = e.group_id AND me.user_id = ${ctx.viewerId}
      WHERE (${text}::text IS NULL OR a.filename ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR a.mime ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR e.title ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR e.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR e.payer_id = ${args.personId ?? null})
        AND (${args.from ?? null}::date IS NULL OR (a.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (a.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND a.created_at IS NULL AND a.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (a.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((a.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND a.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (a.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, a.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "receipt",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.group_id),
      label: `Receipt · ${row.filename}`,
      date: viewerDate(row.date, timeZone),
      expenseId: Number(row.expense_id),
      expenseTitle: row.expense_title,
      filename: row.filename,
      mime: row.mime,
      sizeBytes: Number(row.size_bytes),
      untrusted: true,
      groupName: row.group_name,
    }))),
  };
}

function planSearchRecurring(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  return {
    query: (tx) => tx`
      SELECT r.id, r.group_id, g.name AS group_name, r.title, r.amount_cents, r.currency,
        COUNT(*) OVER() AS total_count,
        r.payer_id, p.display_name AS payer_name, r.cadence, r.active, r.unit_id, gu.name AS unit_name,
        r.category_id, c.name AS category_name, left(r.notes, 400) AS notes,
        r.participant_ids,
        to_char(r.next_date, 'YYYY-MM-DD') AS date
      FROM recurring_expenses r
      JOIN groups g ON g.id = r.group_id
      JOIN users p ON p.id = r.payer_id
      JOIN group_members me ON me.group_id = r.group_id AND me.user_id = ${ctx.viewerId}
      LEFT JOIN group_units gu ON gu.id = r.unit_id
      LEFT JOIN categories c ON c.id = r.category_id
      WHERE (${text}::text IS NULL OR r.title ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR r.notes ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR gu.name ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR c.name ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR r.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR r.payer_id = ${args.personId ?? null}
          OR ${args.personId ?? null} = ANY(r.participant_ids))
        AND (${args.from ?? null}::date IS NULL OR r.next_date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR r.next_date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND r.next_date IS NULL AND r.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            r.next_date < ${cursor?.date ?? null}::date
            OR (r.next_date = ${cursor?.date ?? null}::date AND r.id < ${cursor?.id ?? 0})
            OR r.next_date IS NULL
          ))
        )
      ORDER BY r.next_date DESC NULLS LAST, r.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "recurring",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.group_id),
      label: `${row.title} (${row.cadence}, ${row.active ? "active" : "stopped"})`,
      date: row.date,
      title: row.title,
      amountCents: Number(row.amount_cents),
      currency: row.currency,
      payerId: Number(row.payer_id),
      payerName: row.payer_name,
      categoryId: row.category_id === null ? null : Number(row.category_id),
      categoryName: row.category_name ?? null,
      unitId: row.unit_id === null ? null : Number(row.unit_id),
      unitName: row.unit_name ?? null,
      participantIds: ((row.participant_ids as unknown[] | null) ?? []).map(Number),
      notes: row.notes,
      untrusted: true,
      cadence: row.cadence,
      active: Boolean(row.active),
      groupName: row.group_name,
    }))),
  };
}

function planSearchUnits(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT u.id, u.group_id, g.name AS group_name, u.name,
        COUNT(*) OVER() AS total_count,
        to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM group_units u
      JOIN groups g ON g.id = u.group_id
      JOIN group_members me ON me.group_id = u.group_id AND me.user_id = ${ctx.viewerId}
      WHERE (${text}::text IS NULL OR u.name ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR u.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL)
        AND (${args.from ?? null}::date IS NULL OR (u.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (u.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND u.created_at IS NULL AND u.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (u.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((u.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND u.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (u.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, u.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => ({
      kind: "unit",
      recordId: Number(row.id),
      total_count: row.total_count,
      groupId: Number(row.group_id),
      label: `${row.name} (unit)`,
      date: viewerDate(row.date, timeZone),
      name: row.name,
      groupName: row.group_name,
    }))),
  };
}

function planSearchActivity(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT a.id, a.group_id, g.name AS group_name, a.actor_id, u.display_name AS actor_name,
        COUNT(*) OVER() AS total_count,
        a.type, a.summary, left(a.summary, 300) AS summary_short,
        to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM activity a
      JOIN users u ON u.id = a.actor_id
      LEFT JOIN groups g ON g.id = a.group_id
      WHERE (
          a.group_id IN (SELECT group_id FROM group_members WHERE user_id = ${ctx.viewerId})
          OR (a.group_id IS NULL AND a.actor_id = ${ctx.viewerId})
          OR (a.group_id IS NULL AND a.data->'visibleUserIds' ? ${ctx.viewerId}::text)
        )
        AND (${text}::text IS NULL OR a.summary ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR u.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR a.type ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR a.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR a.actor_id = ${args.personId ?? null})
        AND (${args.from ?? null}::date IS NULL OR (a.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (a.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND a.created_at IS NULL AND a.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (a.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((a.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND a.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (a.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, a.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const date = viewerDate(row.date, timeZone);
      return {
        kind: "activity",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId: row.group_id === null ? null : Number(row.group_id),
        label: `Activity: ${String(row.summary).slice(0, 80)} (${shortDate(String(date ?? ""))})`,
        date,
        type: row.type,
        summary: row.summary_short,
        untrusted: true,
        actorId: Number(row.actor_id),
        actorName: row.actor_name,
        groupName: row.group_name ?? null,
      };
    })),
  };
}

function planSearchNotifications(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT n.id, n.group_id, g.name AS group_name, n.peer_id, n.category, n.type,
        COUNT(*) OVER() AS total_count,
        left(n.title, 200) AS title, left(n.body, 400) AS body, n.read_at,
        to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM notifications n
      LEFT JOIN groups g ON g.id = n.group_id
      WHERE n.user_id = ${ctx.viewerId} AND notification_visible(n)
        AND (${text}::text IS NULL OR n.title ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR n.body ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR n.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR n.peer_id = ${args.personId ?? null})
        AND (${args.from ?? null}::date IS NULL OR (n.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (n.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND n.created_at IS NULL AND n.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (n.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((n.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND n.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (n.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, n.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const date = viewerDate(row.date, timeZone);
      return {
        kind: "notification",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId: null,
        label: `${row.title} (${shortDate(String(date ?? ""))})`,
        date,
        title: row.title,
        body: row.body,
        untrusted: true,
        category: row.category,
        type: row.type,
        read: row.read_at !== null,
        groupName: row.group_name ?? null,
      };
    })),
  };
}

function planSearchNudges(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT n.id, n.group_id, g.name AS group_name, n.from_id, u.display_name AS from_name,
        COUNT(*) OVER() AS total_count,
        left(n.note, 300) AS note, n.seen_at,
        to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
      FROM nudges n
      JOIN users u ON u.id = n.from_id
      LEFT JOIN groups g ON g.id = n.group_id
      WHERE n.to_id = ${ctx.viewerId}
        AND (${text}::text IS NULL OR n.note ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR u.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL OR n.group_id = ${args.groupId ?? null})
        AND (${args.personId ?? null}::bigint IS NULL OR n.from_id = ${args.personId ?? null})
        AND (${args.from ?? null}::date IS NULL OR (n.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (n.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND n.created_at IS NULL AND n.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (n.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((n.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND n.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (n.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, n.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const date = viewerDate(row.date, timeZone);
      return {
        kind: "nudge",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId: null,
        label: `Nudge from ${row.from_name} (${shortDate(String(date ?? ""))})`,
        date,
        fromId: Number(row.from_id),
        fromName: row.from_name,
        note: row.note,
        untrusted: true,
        seen: row.seen_at !== null,
        groupName: row.group_name ?? null,
      };
    })),
  };
}

function planSearchFriendRequests(ctx: ToolContext, args: z.infer<typeof searchSchema>, cursor: SearchCursorPos | null): PlannedQuery<SearchPage> {
  const text = likeEscape(args.query ?? null);
  const timeZone = viewerTimeZone(ctx.timeZone);
  return {
    query: (tx) => tx`
      SELECT fr.id, fr.from_id, fr.to_id, u.id AS other_id, u.display_name, u.username,
        CASE WHEN fr.to_id = ${ctx.viewerId} THEN 'incoming' ELSE 'outgoing' END AS direction,
        to_char(fr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date,
        COUNT(*) OVER() AS total_count
      FROM friend_requests fr
      JOIN users u ON u.id = CASE WHEN fr.to_id = ${ctx.viewerId} THEN fr.from_id ELSE fr.to_id END
      WHERE (fr.from_id = ${ctx.viewerId} OR fr.to_id = ${ctx.viewerId})
        AND (${text}::text IS NULL OR u.display_name ILIKE '%' || ${text} || '%' ESCAPE '\\'
          OR u.username ILIKE '%' || ${text} || '%' ESCAPE '\\')
        AND (${args.groupId ?? null}::bigint IS NULL)
        AND (${args.personId ?? null}::bigint IS NULL OR u.id = ${args.personId ?? null})
        AND (${args.from ?? null}::date IS NULL OR (fr.created_at AT TIME ZONE ${timeZone})::date >= ${args.from ?? null}::date)
        AND (${args.to ?? null}::date IS NULL OR (fr.created_at AT TIME ZONE ${timeZone})::date <= ${args.to ?? null}::date)
        AND (
          ${cursor === null ? 1 : 0} = 1
          OR (${cursor?.date ?? null}::date IS NULL AND fr.created_at IS NULL AND fr.id < ${cursor?.id ?? 0})
          OR (${cursor?.date ?? null}::date IS NOT NULL AND (
            (fr.created_at AT TIME ZONE ${timeZone})::date < ${cursor?.date ?? null}::date
            OR ((fr.created_at AT TIME ZONE ${timeZone})::date = ${cursor?.date ?? null}::date AND fr.id < ${cursor?.id ?? 0})
          ))
        )
      ORDER BY (fr.created_at AT TIME ZONE ${timeZone})::date DESC NULLS LAST, fr.id DESC
      LIMIT ${args.limit + 1}`,
    map: (rows) => toHits(rows.map((row) => {
      const direction = String(row.direction);
      return {
        kind: "friend_request",
        recordId: Number(row.id),
        total_count: row.total_count,
        groupId: null,
        label: direction === "incoming"
          ? `Friend request from ${row.display_name}`
          : `Friend request to ${row.display_name}`,
        date: viewerDate(row.date, timeZone),
        direction,
        otherId: Number(row.other_id),
        displayName: row.display_name,
        username: row.username,
      };
    })),
  };
}

function hitSubjects(ctx: ToolContext, hit: SearchHit): EvidenceSubject[] {
  const payload = hit.payload;
  if (hit.kind === "comment" || hit.kind === "message" || hit.kind === "receipt") {
    const group = hit.groupId !== null && typeof payload.groupName === "string"
      ? { id: hit.groupId, name: payload.groupName }
      : null;
    const date = hit.date ? shortDate(String(hit.date)) : "";
    let detail: string;
    if (hit.kind === "comment") {
      const author = typeof payload.authorName === "string" ? payload.authorName : "Someone";
      const on = typeof payload.expenseTitle === "string" ? payload.expenseTitle : hit.label;
      detail = `${author} commented on ${on}${date ? ` on ${date}` : ""}: "${String(payload.body ?? "")}"`;
    } else if (hit.kind === "message") {
      const sender = typeof payload.senderName === "string" ? payload.senderName : "Someone";
      detail = `${sender}${date ? ` on ${date}` : ""}: "${String(payload.body ?? "")}"`;
    } else {
      detail = `Receipt ${String(payload.filename ?? "")}${date ? ` on ${date}` : ""}`;
    }
    return [recordSubject({
      recordKind: hit.kind,
      recordId: hit.recordId,
      title: hit.label,
      date: hit.date,
      group,
      currency: "",
      amountCents: 0,
      payer: null,
      shares: [],
      href: hit.href,
      receiptHref: null,
      detail,
    })];
  }
  const currency = typeof payload.currency === "string" ? payload.currency : null;
  const amountCents = Number(payload.amountCents);
  if (!currency || !Number.isFinite(amountCents)) return [];
  const group = hit.groupId !== null && typeof payload.groupName === "string"
    ? { id: hit.groupId, name: payload.groupName }
    : null;
  const base = {
    date: hit.date,
    group,
    currency,
    amountCents,
    href: hit.href,
    receiptHref: null,
  };
  if (hit.kind === "expense") {
    const payer = Number(payload.payerId) > 0
      ? subjectPerson(
        ctx,
        Number(payload.payerId),
        typeof payload.payerName === "string" ? payload.payerName : `Member ${payload.payerId}`,
        typeof payload.payerUsername === "string" ? payload.payerUsername : null
      )
      : null;
    return [recordSubject({
      ...base,
      recordKind: "expense",
      recordId: hit.recordId,
      title: typeof payload.title === "string" ? payload.title : hit.label,
      payer,
      shares: [],
    })];
  }
  if (hit.kind === "payment") {
    const payerId = Number(payload.payerId);
    const recipientId = Number(payload.recipientId);
    if (!(payerId > 0) || !(recipientId > 0)) return [];
    return [paymentSubject({
      ...base,
      paymentId: hit.recordId,
      title: hit.label,
      payer: subjectPerson(ctx, payerId, typeof payload.payerName === "string" ? payload.payerName : `Member ${payerId}`),
      recipient: subjectPerson(ctx, recipientId, typeof payload.recipientName === "string" ? payload.recipientName : `Member ${recipientId}`),
    })];
  }
  if (hit.kind === "adjustment" || hit.kind === "recurring") {
    const payer = Number(payload.payerId) > 0
      ? evidencePerson({
        id: Number(payload.payerId),
        name: typeof payload.payerName === "string" ? payload.payerName : `Member ${payload.payerId}`,
      })
      : null;
    return [recordSubject({
      ...base,
      recordKind: hit.kind,
      recordId: hit.recordId,
      title: typeof payload.title === "string" ? payload.title : hit.label,
      payer,
      shares: [],
    })];
  }
  return [];
}

function duplicateNames(ctx: ToolContext, extra: { id: number; name: string }[] = []): Set<string> {
  const people = new Map<number, string>(ctx.memberNames);
  for (const person of extra) {
    people.set(person.id, person.name);
  }
  const counts = new Map<string, number>();
  for (const name of people.values()) counts.set(name, (counts.get(name) ?? 0) + 1);
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name));
}

function subjectPerson(ctx: ToolContext, id: number, name: string, username: string | null = null): EvidencePerson {
  return evidencePerson({
    id,
    name,
    username: username ?? ctx.memberUsernames?.get(id) ?? null,
    sameName: duplicateNames(ctx, [{ id, name }]).has(name),
  });
}

async function hydrateExpenseSubjects(
  ctx: ToolContext,
  subjects: EvidenceSubject[],
  ids: number[],
): Promise<EvidenceSubject[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return subjects;
  const targetSet = new Set(unique);
  const rows = (await sql`
    SELECT e.id AS expense_id, e.payer_id, p.display_name AS payer_name, p.username AS payer_username,
      es.user_id AS share_user_id, u.display_name AS share_name, u.username AS share_username, es.share_cents
    FROM expenses e
    JOIN users p ON p.id = e.payer_id
    LEFT JOIN expense_shares es ON es.expense_id = e.id
    LEFT JOIN users u ON u.id = es.user_id
    WHERE e.id = ANY(${unique}::bigint[])
    ORDER BY e.id, es.user_id`) ?? [];
  const users = new Map<number, { name: string; username: string | null }>();
  const payers = new Map<number, { id: number; name: string; username: string | null }>();
  const rawShares = new Map<number, { userId: number; name: string; username: string | null; cents: number }[]>();
  for (const subject of subjects) {
    if (subject.kind === "record" && subject.recordKind === "expense" && targetSet.has(subject.recordId) && subject.payer) {
      users.set(subject.payer.id, {
        name: subject.payer.name,
        username: subject.payer.username ?? ctx.memberUsernames?.get(subject.payer.id) ?? null,
      });
    }
  }
  for (const row of rows) {
    const expenseId = Number(row.expense_id);
    const payerId = Number(row.payer_id);
    if (!Number.isSafeInteger(expenseId) || !Number.isSafeInteger(payerId) || typeof row.payer_name !== "string") continue;
    if (!payers.has(expenseId)) {
      const payer = {
        id: payerId,
        name: String(row.payer_name),
        username: typeof row.payer_username === "string"
          ? row.payer_username
          : ctx.memberUsernames?.get(payerId) ?? null,
      };
      payers.set(expenseId, payer);
      users.set(payerId, { name: payer.name, username: payer.username });
    }
    if (row.share_user_id === null || row.share_user_id === undefined || row.share_cents === null) continue;
    const userId = Number(row.share_user_id);
    const name = typeof row.share_name === "string" ? row.share_name : `Member ${userId}`;
    const username = typeof row.share_username === "string"
      ? row.share_username
      : ctx.memberUsernames?.get(userId) ?? null;
    if (!users.has(userId)) users.set(userId, { name, username });
    const list = rawShares.get(expenseId) ?? [];
    list.push({ userId, name, username, cents: Number(row.share_cents) });
    rawShares.set(expenseId, list);
  }
  const duplicates = duplicateNames(ctx, [...users.entries()].map(([id, user]) => ({ id, name: user.name })));
  const sharesByExpense = new Map<number, EvidenceShare[]>();
  for (const [expenseId, entries] of rawShares.entries()) {
    sharesByExpense.set(expenseId, entries.map((entry) => {
      const user = users.get(entry.userId);
      const name = user?.name ?? entry.name;
      return {
        person: evidencePerson({
          id: entry.userId,
          name,
          username: user?.username ?? entry.username,
          sameName: duplicates.has(name),
        }),
        cents: entry.cents,
      };
    }));
  }
  return subjects.map((subject) => {
    if (subject.kind !== "record" || subject.recordKind !== "expense" || !targetSet.has(subject.recordId)) return subject;
    const payer = payers.get(subject.recordId);
    const payerId = payer?.id ?? subject.payer?.id ?? null;
    const payerUser = payerId !== null ? users.get(payerId) : null;
    const payerName = payer?.name ?? payerUser?.name ?? subject.payer?.name ?? (payerId !== null ? `Member ${payerId}` : "");
    return {
      ...subject,
      payer: payerId !== null
        ? evidencePerson({
          id: payerId,
          name: payerName,
          username: payer?.username ?? payerUser?.username ?? subject.payer?.username ?? null,
          sameName: duplicates.has(payerName),
        })
        : null,
      shares: sharesByExpense.get(subject.recordId) ?? subject.shares,
    };
  });
}

async function loadExpenseShares(ctx: ToolContext, subjects: EvidenceSubject[]): Promise<EvidenceSubject[]> {
  const expenseIds = subjects
    .filter((subject): subject is Extract<EvidenceSubject, { kind: "record" }> =>
      subject.kind === "record" && subject.recordKind === "expense")
    .map((subject) => subject.recordId);
  if (expenseIds.length === 0 || expenseIds.length > 5) return subjects;
  return hydrateExpenseSubjects(ctx, subjects, expenseIds);
}

export async function hydrateSelectedSubjects(
  ctx: ToolContext,
  subjects: EvidenceSubject[]
): Promise<EvidenceSubject[]> {
  const ids = subjects
    .filter((subject): subject is Extract<EvidenceSubject, { kind: "record" }> =>
      subject.kind === "record" &&
      subject.recordKind === "expense" &&
      (subject.payer === null || subject.shares.length === 0))
    .map((subject) => subject.recordId);
  if (ids.length === 0) return subjects;
  return hydrateExpenseSubjects(ctx, subjects, ids);
}

const SEARCH_RESULT_CHAR_CAP = 8_000;

function searchResultEntry(entry: SearchHit): Record<string, unknown> {
  const common = { ref: entry.ref, kind: entry.kind, label: entry.label, href: entry.href };
  if (entry.kind !== "expense") {
    return {
      ...entry.payload,
      ...common,
      groupId: entry.groupId,
      groupName: entry.payload.groupName ?? null,
    };
  }
  const payload = entry.payload;
  const result: Record<string, unknown> = {
    ref: entry.ref,
    title: payload.title,
    date: payload.date,
    amountCents: payload.amountCents,
    currency: payload.currency,
    groupId: payload.groupId,
    groupName: payload.groupName,
    payerName: payload.payerName,
  };
  if (Array.isArray(payload.matched) && payload.matched.length > 0) result.matched = payload.matched;
  return result;
}

async function searchRecords(ctx: ToolContext, args: z.infer<typeof searchSchema>): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const kinds: z.infer<typeof searchSchema>["kind"][] = args.kind === "all"
    ? ["expense", "payment", "adjustment", "group", "person", "message", "comment", "receipt", "recurring", "unit", "activity", "notification", "nudge", "friend_request"]
    : [args.kind];
  const state = ctx.searchState ?? (ctx.searchState = { pages: 0 });
  if (state.pages >= MAX_SEARCH_PAGES_PER_TURN) {
    throw new ToolInputError("You have reached the search page limit for this turn. Answer with what you have and say how many of how many matching records it covers.");
  }
  state.pages++;
  const afterToken = args.after ? decodeAfter(args.after, args, timeZone) : null;
  const hash = filtersHash(args, timeZone);
  const hits: SearchHit[] = [];
  const refs: RefInfo[] = [];
  let computedTotal = 0;
  const positions = afterToken
    ? positionsFromAfter(afterToken, kinds)
    : null;
  const plans: PlannedQuery<SearchPage>[] = [];
  for (const kind of kinds) {
    const position = positions ? positions.get(kind) ?? null : null;
    if (position === "done") continue;
    const plan = kind === "expense" ? planSearchExpenses(ctx, args, position)
      : kind === "payment" ? planSearchPayments(ctx, args, position)
        : kind === "adjustment" ? planSearchAdjustments(ctx, args, position)
          : kind === "group" ? planSearchGroups(ctx, args, position)
            : kind === "person" ? planSearchPeople(ctx, args, position)
              : kind === "message" ? planSearchMessages(ctx, args, position)
                : kind === "comment" ? planSearchComments(ctx, args, position)
                  : kind === "receipt" ? planSearchReceipts(ctx, args, position)
                    : kind === "recurring" ? planSearchRecurring(ctx, args, position)
                      : kind === "unit" ? planSearchUnits(ctx, args, position)
                        : kind === "activity" ? planSearchActivity(ctx, args, position)
                          : kind === "notification" ? planSearchNotifications(ctx, args, position)
                            : kind === "nudge" ? planSearchNudges(ctx, args, position)
                              : planSearchFriendRequests(ctx, args, position);
    plans.push(plan);
  }
  const pages = await executePlannedReads(plans);
  for (const result of pages) {
    hits.push(...result.hits);
    refs.push(...result.refs);
    computedTotal += result.total;
  }
  hits.sort(compareHits);
  const totalMatches = afterToken?.total ?? computedTotal;
  const offset = afterToken?.covered ?? 0;
  let page = hits.slice(0, args.limit);
  const refByKey = new Map<string, RefInfo>();
  for (const ref of refs) refByKey.set(`${ref.ref}:${ref.groupId ?? "null"}`, ref);
  let pageRefs: RefInfo[] = [];
  let result: Record<string, unknown> = {};
  let pageCovered = offset + page.length;
  for (;;) {
    pageRefs = page
      .map((entry) => refByKey.get(`${entry.ref}:${entry.groupId ?? "null"}`))
      .filter((ref): ref is RefInfo => Boolean(ref));
    pageCovered = offset + page.length;
    const moreInPage = hits.length > page.length;
    const moreBeyondPage = pageCovered < totalMatches;
    const exhaustive = pageCovered >= totalMatches && !moreInPage && offset + hits.length >= totalMatches;
    const last = page[page.length - 1];
    let hasMore = !exhaustive && Boolean(last) && (moreInPage || moreBeyondPage);
    const after = hasMore && last
      ? encodeAfter({
        kind: args.kind === "all" ? "all" : last.kind,
        date: last.date,
        rank: args.kind === "all" ? KIND_RANK[last.kind] ?? 9 : null,
        id: last.sortId,
        covered: pageCovered,
        total: Math.max(totalMatches, pageCovered),
        hash,
      })
      : null;
    result = {
      ok: true,
      results: page.map(searchResultEntry),
      truncated: !exhaustive,
      hasMore,
      exhaustive,
      totalMatches: Math.max(totalMatches, pageCovered),
      covered: pageCovered,
      after,
    };
    if (JSON.stringify(result).length <= SEARCH_RESULT_CHAR_CAP || page.length <= 1) break;
    page = page.slice(0, -1);
    hasMore = true;
  }
  const subjects = await loadExpenseShares(ctx, dedupeSubjects(page.flatMap((hit) => hitSubjects(ctx, hit))));
  return {
    ok: true,
    result,
    refs: pageRefs,
    rowCount: page.length,
    error: null,
    subjects,
    coverage: {
      signature: hash,
      query: args.query ?? "",
      kind: args.kind,
      total: Number(result.totalMatches),
      covered: Number(result.covered),
      exhaustive: Boolean(result.exhaustive),
    },
  };
}

interface SummaryHit {
  ref: string;
  kind: "expense" | "payment";
  label: string;
  href: string;
  recordId: number;
  groupId: number | null;
  groupName: string | null;
  date: string | null;
  amountCents: number;
  measureCents: number;
  currency: string;
  paymentCounterpartyId?: number;
  paymentCounterpartyName?: string | null;
  paymentPayerId?: number;
  paymentPayerName?: string;
  paymentRecipientId?: number;
  paymentRecipientName?: string;
  hasShare?: boolean;
}

function summaryContribution(hit: SummaryHit): EvidenceContribution {
  return {
    kind: hit.kind,
    recordId: hit.recordId,
    title: hit.label.replace(/\s*\([^)]*\)\s*$/, ""),
    href: hit.href,
    amountCents: hit.measureCents,
    currency: hit.currency,
    date: hit.date,
  };
}

interface SummaryPart {
  kind: "expense" | "payment";
  count: number;
  byCurrency: Map<string, { count: number; totalCents: number }>;
  shareByCurrency: Map<string, number>;
  hits: SummaryHit[];
}

function summarySearchArgs(args: z.infer<typeof summarizeSchema>, kind: z.infer<typeof searchSchema>["kind"]): z.infer<typeof searchSchema> {
  return {
    query: args.query,
    kind,
    groupId: args.groupId,
    personId: args.personId,
    from: args.from,
    to: args.to,
    minAmountCents: args.minAmountCents,
    maxAmountCents: args.maxAmountCents,
    currency: args.currency,
    limit: 50,
  } as z.infer<typeof searchSchema>;
}

function planSummarizeExpenses(
  ctx: ToolContext,
  args: z.infer<typeof summarizeSchema>,
  searchArgs: z.infer<typeof searchSchema>
): PlannedQuery<SummaryPart> {
  const filter = expenseFilter(ctx, searchArgs, null);
  const viewer = `$${filter.values.length + 1}`;
  const measure = args.measure === "your_share" ? "COALESCE(es.share_cents, 0)" : "e.amount_cents";
  const text = `
    WITH matched AS (
      SELECT e.id, e.title, to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.amount_cents,
        e.currency, e.group_id, g.name AS group_name, ${measure} AS measure_cents,
        ${args.measure === "your_share" ? "es.user_id IS NOT NULL" : "false"} AS has_share
      FROM expenses e
      JOIN groups g ON g.id = e.group_id
      ${args.measure === "your_share" ? `LEFT JOIN expense_shares es ON es.expense_id = e.id AND es.user_id = ${viewer}` : ""}
      WHERE ${filter.text}
    )
    SELECT
      (SELECT count(*)::int FROM matched) AS match_count,
      (SELECT COALESCE(jsonb_agg(t ORDER BY t.currency), '[]'::jsonb) FROM (
        SELECT currency, count(*)::int AS count, sum(measure_cents)::bigint AS total_cents,
          count(*) FILTER (WHERE has_share)::int AS share_count
        FROM matched GROUP BY currency
      ) t) AS by_currency,
      (SELECT COALESCE(jsonb_agg(s ORDER BY s.date DESC NULLS LAST, s.id DESC), '[]'::jsonb) FROM (
        SELECT * FROM matched ORDER BY date DESC NULLS LAST, id DESC LIMIT 20
      ) s) AS sample,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.date DESC NULLS LAST, r.id DESC), '[]'::jsonb) FROM (
        SELECT id, title, date, amount_cents, measure_cents, currency, group_id, group_name, has_share FROM matched
      ) r) AS all_refs`;
  const values = [...filter.values, ctx.viewerId];
  return {
    query: (tx) => buildParameterizedQuery(tx, text, values),
    map: (rows) => summaryPart(rows[0], "expense", ctx.viewerId),
  };
}

function planSummarizePayments(
  ctx: ToolContext,
  args: z.infer<typeof summarizeSchema>,
  searchArgs: z.infer<typeof searchSchema>
): PlannedQuery<SummaryPart> {
  const filter = paymentFilter(ctx, searchArgs, null);
  const viewer = `$${filter.values.length + 1}`;
  const shareClause = args.measure === "your_share" ? `AND (s.payer_id = ${viewer} OR s.recipient_id = ${viewer})` : "";
  const text = `
    WITH matched AS (
      SELECT s.id, s.payer_id, p.display_name AS payer_name, s.recipient_id, r.display_name AS recipient_name,
        to_char(s.settled_date, 'YYYY-MM-DD') AS date, s.amount_cents, s.currency, s.group_id, g.name AS group_name,
        s.amount_cents AS measure_cents
      FROM settlements s
      LEFT JOIN groups g ON g.id = s.group_id
      JOIN users p ON p.id = s.payer_id
      JOIN users r ON r.id = s.recipient_id
      WHERE ${filter.text} ${shareClause}
    )
    SELECT
      (SELECT count(*)::int FROM matched) AS match_count,
      (SELECT COALESCE(jsonb_agg(t ORDER BY t.currency), '[]'::jsonb) FROM (
        SELECT currency, count(*)::int AS count, sum(measure_cents)::bigint AS total_cents
        FROM matched GROUP BY currency
      ) t) AS by_currency,
      (SELECT COALESCE(jsonb_agg(s ORDER BY s.date DESC NULLS LAST, s.id DESC), '[]'::jsonb) FROM (
        SELECT * FROM matched ORDER BY date DESC NULLS LAST, id DESC LIMIT 20
      ) s) AS sample,
      (SELECT COALESCE(jsonb_agg(r ORDER BY r.date DESC NULLS LAST, r.id DESC), '[]'::jsonb) FROM (
        SELECT id, payer_id, payer_name, recipient_id, recipient_name, date, amount_cents, measure_cents, currency, group_id, group_name FROM matched
      ) r) AS all_refs`;
  const values = [...filter.values, ctx.viewerId];
  return {
    query: (tx) => buildParameterizedQuery(tx, text, values),
    map: (rows) => summaryPart(rows[0], "payment", ctx.viewerId),
  };
}

function summaryPart(row: Record<string, unknown> | undefined, kind: "expense" | "payment", viewerId: number): SummaryPart {
  const byCurrency = new Map<string, { count: number; totalCents: number }>();
  const shareByCurrency = new Map<string, number>();
  for (const entry of (Array.isArray(row?.by_currency) ? row?.by_currency : []) as Record<string, unknown>[]) {
    const currency = String(entry.currency);
    const current = byCurrency.get(currency) ?? { count: 0, totalCents: 0 };
    current.count += Number(entry.count) || 0;
    current.totalCents += Number(entry.total_cents) || 0;
    byCurrency.set(currency, current);
    shareByCurrency.set(currency, (shareByCurrency.get(currency) ?? 0) + (Number(entry.share_count) || 0));
  }
  const rawHits = (Array.isArray(row?.all_refs) ? row?.all_refs : []) as Record<string, unknown>[];
  const hits: SummaryHit[] = rawHits.map((entry) => {
    const id = Number(entry.id);
    const groupId = entry.group_id === null || entry.group_id === undefined ? null : Number(entry.group_id);
    const date = entry.date === null || entry.date === undefined ? null : String(entry.date);
    if (kind === "expense") {
      const label = `${String(entry.title)} (${date})`;
      const info = refInfo("expense", id, label, groupId, undefined, entry.group_name === null ? null : String(entry.group_name));
      return {
        ref: info.ref, kind, label, href: info.href, recordId: id, groupId,
        groupName: entry.group_name === null ? null : String(entry.group_name),
        date, amountCents: Number(entry.amount_cents), measureCents: Number(entry.measure_cents ?? entry.amount_cents),
        currency: String(entry.currency), hasShare: entry.has_share === true,
      };
    }
    const payerId = Number(entry.payer_id);
    const recipientId = Number(entry.recipient_id);
    const label = paymentLabel({
      viewerId,
      payerId,
      recipientId,
      payerName: String(entry.payer_name),
      recipientName: String(entry.recipient_name),
      date: String(date),
    });
    const counterparty = payerId === viewerId ? recipientId : payerId;
    const counterpartyName = payerId === viewerId ? String(entry.recipient_name) : String(entry.payer_name);
    const info = refInfo("payment", id, label, groupId, counterparty, entry.group_name === null ? null : String(entry.group_name));
    return {
      ref: info.ref, kind, label, href: info.href, recordId: id, groupId,
      groupName: entry.group_name === null ? null : String(entry.group_name),
      date, amountCents: Number(entry.amount_cents), measureCents: Number(entry.measure_cents ?? entry.amount_cents),
      currency: String(entry.currency), paymentCounterpartyId: counterparty, paymentCounterpartyName: counterpartyName,
      paymentPayerId: payerId, paymentPayerName: String(entry.payer_name),
      paymentRecipientId: recipientId, paymentRecipientName: String(entry.recipient_name),
      hasShare: true,
    };
  });
  return { kind, count: Number(row?.match_count) || 0, byCurrency, shareByCurrency, hits };
}

function summarySort(left: SummaryHit, right: SummaryHit): number {
  if (left.date !== right.date) {
    if (left.date === null) return 1;
    if (right.date === null) return -1;
    return left.date < right.date ? 1 : -1;
  }
  const rank = (KIND_RANK[left.kind] ?? 9) - (KIND_RANK[right.kind] ?? 9);
  if (rank !== 0) return rank;
  return right.recordId - left.recordId;
}

interface PayerRow {
  currency: string;
  payerId: number;
  payerName: string;
  payerUsername?: string | null;
  isViewer: boolean;
  count: number;
  totalCents: number;
  rank: number;
  tied: boolean;
  refs: { id: number; title: string; date: string | null; amountCents: number; groupId: number | null; groupName: string | null }[];
}

async function accessiblePersonIds(ctx: ToolContext, ids: number[]): Promise<Set<number>> {
  const wanted = [...new Set(ids)].filter((id) => id !== ctx.viewerId);
  const accessible = new Set(wanted.filter((id) => ctx.memberIds.has(id)));
  const unresolved = wanted.filter((id) => !accessible.has(id));
  if (unresolved.length === 0) return accessible;
  const rows = await sql`
    SELECT DISTINCT u.id FROM users u
    WHERE u.id = ANY(${unresolved}::bigint[]) AND u.deleted_at IS NULL AND u.id <> ${ctx.viewerId}
      AND (
        EXISTS (
          SELECT 1 FROM group_members mine
          JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = u.id
          WHERE mine.user_id = ${ctx.viewerId}
        )
        OR EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.user_a = LEAST(${ctx.viewerId}, u.id) AND f.user_b = GREATEST(${ctx.viewerId}, u.id)
        )
      )`;
  for (const row of rows ?? []) accessible.add(Number(row.id));
  return accessible;
}

async function summarizePaidBy(ctx: ToolContext, args: z.infer<typeof summarizeSchema>): Promise<ToolOutcome> {
  const payerId = args.payerId ?? args.personId;
  const searchArgs = {
    ...summarySearchArgs(args, "expense"),
    ...(payerId !== undefined ? { personId: payerId } : {}),
  } as z.infer<typeof searchSchema>;
  const filter = expenseFilter(ctx, searchArgs, null, true);
  const rows = await runQuery<Record<string, unknown>>(`
    WITH matched AS (
      SELECT e.id, e.title, to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.amount_cents,
        e.currency, e.group_id, g.name AS group_name, e.payer_id, p.display_name AS payer_name, p.username AS payer_username
      FROM expenses e
      JOIN groups g ON g.id = e.group_id
      JOIN users p ON p.id = e.payer_id
      WHERE ${filter.text}
    )
    SELECT currency, payer_id, payer_name, count(*)::int AS count, sum(amount_cents)::bigint AS total_cents,
      COALESCE(jsonb_agg(jsonb_build_object(
        'id', id, 'title', title, 'date', date, 'amount_cents', amount_cents,
        'group_id', group_id, 'group_name', group_name
      ) ORDER BY date DESC NULLS LAST, id DESC), '[]'::jsonb) AS refs
    FROM matched
    GROUP BY currency, payer_id, payer_name
    ORDER BY currency, total_cents DESC, payer_name`,
  filter.values);
  const payers: PayerRow[] = [];
  const byCurrency = new Map<string, { count: number; totalCents: number }>();
  for (const row of rows) {
    const currency = String(row.currency);
    const refs = (Array.isArray(row.refs) ? row.refs : []) as Record<string, unknown>[];
    const totalCents = Number(row.total_cents) || 0;
    const count = Number(row.count) || 0;
    payers.push({
      currency,
      payerId: Number(row.payer_id),
      payerName: String(row.payer_name),
      payerUsername: typeof row.payer_username === "string"
        ? row.payer_username
        : ctx.memberUsernames?.get(Number(row.payer_id)) ?? null,
      isViewer: Number(row.payer_id) === ctx.viewerId,
      count,
      totalCents,
      rank: 0,
      tied: false,
      refs: refs.map((entry) => ({
        id: Number(entry.id),
        title: String(entry.title),
        date: entry.date === null || entry.date === undefined ? null : String(entry.date),
        amountCents: Number(entry.amount_cents),
        groupId: entry.group_id === null || entry.group_id === undefined ? null : Number(entry.group_id),
        groupName: entry.group_name === null || entry.group_name === undefined ? null : String(entry.group_name),
      })),
    });
    const totals = byCurrency.get(currency) ?? { count: 0, totalCents: 0 };
    totals.count += count;
    totals.totalCents += totalCents;
    byCurrency.set(currency, totals);
  }
  if (args.groupId !== undefined && args.groupId === ctx.groupId) {
    const currencies = byCurrency.size > 0 ? [...byCurrency.keys()] : [ctx.groupCurrency];
    for (const currency of currencies) {
      for (const memberId of ctx.memberIds) {
        if (payers.some((entry) => entry.currency === currency && entry.payerId === memberId)) continue;
        payers.push({
          currency,
          payerId: memberId,
          payerName: ctx.memberNames.get(memberId) ?? `Member ${memberId}`,
          isViewer: memberId === ctx.viewerId,
          count: 0,
          totalCents: 0,
          rank: 0,
          tied: false,
          refs: [],
        });
      }
    }
  }
  for (const currency of new Set(payers.map((entry) => entry.currency))) {
    const group = payers.filter((entry) => entry.currency === currency);
    for (const entry of group) {
      entry.rank = 1 + group.filter((other) => other.totalCents > entry.totalCents).length;
      entry.tied = group.some((other) => other.payerId !== entry.payerId && other.totalCents === entry.totalCents);
    }
  }
  const currencyRows = [...byCurrency.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, entry]) => ({
      currency,
      count: entry.count,
      total: fmtMoney(entry.totalCents, currency),
      totalCents: entry.totalCents,
      payerCount: payers.filter((payer) => payer.currency === currency).length,
      payers: payers
        .filter((payer) => payer.currency === currency)
        .map((payer) => ({
          personId: payer.payerId,
          personName: payer.isViewer ? "you" : payer.payerName,
          isViewer: payer.isViewer,
          count: payer.count,
          total: fmtMoney(payer.totalCents, currency),
          totalCents: payer.totalCents,
          rank: payer.rank,
          tied: payer.tied,
          refs: payer.refs.map((ref) => `expense:${ref.id}`),
        })),
    }));
  const subjects: EvidenceSubject[] = [];
  const refs: RefInfo[] = [];
  const refKeys = new Set<string>();
  const groupRefs = new Map<string, RefInfo>();
  const duplicates = duplicateNames(
    ctx,
    payers.map((payer) => ({ id: payer.payerId, name: payer.payerName }))
  );
  const accessiblePayers = await accessiblePersonIds(ctx, payers.map((payer) => payer.payerId));
  for (const [currency, entry] of byCurrency.entries()) {
    const records: EvidenceContribution[] = [];
    for (const payer of payers.filter((candidate) => candidate.currency === currency)) {
      for (const ref of payer.refs) {
        records.push({
          kind: "expense",
          recordId: ref.id,
          title: ref.title,
          href: refInfo("expense", ref.id, `${ref.title} (${ref.date ?? ""})`, ref.groupId, undefined, ref.groupName).href,
          amountCents: ref.amountCents,
          currency,
          date: ref.date,
        });
      }
    }
    subjects.push(aggregateSubject({
      measure: "total_spend",
      payer: null,
      scope: "all",
      group: null,
      currency,
      amountCents: entry.totalCents,
      count: entry.count,
      records,
    }));
  }
  for (const payer of payers) {
    const payerGroupIds = new Set(payer.refs.map((ref) => ref.groupId).filter((id): id is number => id !== null));
    const singleGroupId = payerGroupIds.size === 1 ? [...payerGroupIds][0] : null;
    const groupId = args.groupId ?? singleGroupId;
    const groupName = args.groupId === ctx.groupId
      ? ctx.groupName
      : singleGroupId !== null ? payer.refs.find((ref) => ref.groupId === singleGroupId)?.groupName ?? null : null;
    subjects.push(aggregateSubject({
      measure: "paid_by",
      payer: evidencePerson({
        id: payer.payerId,
        name: payer.isViewer ? "you" : payer.payerName,
        username: payer.payerUsername ?? null,
        sameName: !payer.isViewer && duplicates.has(payer.payerName),
      }),
      scope: groupId !== null ? "group" : "all",
      group: groupId !== null ? { id: groupId, name: groupName ?? ctx.groupName } : null,
      currency: payer.currency,
      amountCents: payer.totalCents,
      count: payer.count,
      records: payer.refs.map((ref) => ({
        kind: "expense",
        recordId: ref.id,
        title: ref.title,
        href: refInfo("expense", ref.id, `${ref.title} (${ref.date ?? ""})`, ref.groupId, undefined, ref.groupName).href,
        amountCents: ref.amountCents,
        currency: payer.currency,
        date: ref.date,
      })),
    }));
    if (payer.payerId !== ctx.viewerId && accessiblePayers.has(payer.payerId)) {
      const personRef = refInfo("person", payer.payerId, payer.payerName, null);
      if (!refKeys.has(`${personRef.ref}:null`)) {
        refKeys.add(`${personRef.ref}:null`);
        refs.push(personRef);
      }
    }
    for (const entry of payer.refs) {
      const label = `${entry.title} (${entry.date ?? ""})`;
      const info = refInfo("expense", entry.id, label, entry.groupId, undefined, entry.groupName);
      if (!refKeys.has(`${info.ref}:${entry.groupId ?? "null"}`)) {
        refKeys.add(`${info.ref}:${entry.groupId ?? "null"}`);
        refs.push(info);
      }
      if (entry.groupId !== null && entry.groupName) {
        const groupInfo = refInfo("group", entry.groupId, entry.groupName, entry.groupId, undefined, entry.groupName);
        groupRefs.set(groupInfo.ref, groupInfo);
      }
      subjects.push(recordSubject({
        recordKind: "expense",
        recordId: entry.id,
        title: entry.title,
        date: entry.date ?? null,
        group: entry.groupId !== null ? { id: entry.groupId, name: entry.groupName ?? ctx.groupName } : null,
        currency: payer.currency,
        amountCents: entry.amountCents,
        payer: evidencePerson({
          id: payer.payerId,
          name: payer.payerName,
          username: payer.payerUsername ?? null,
          sameName: duplicates.has(payer.payerName),
        }),
        shares: [],
        href: info.href,
        receiptHref: null,
      }));
    }
  }
  refs.push(...groupRefs.values());
  const matchCount = payers.reduce((sum, payer) => sum + payer.count, 0);
  const result = {
    ok: true,
    measure: "paid_by",
    matchCount,
    exhaustive: true,
    byCurrency: currencyRows,
    payers: payers
      .sort((left, right) => left.currency.localeCompare(right.currency) || left.rank - right.rank || left.payerName.localeCompare(right.payerName))
      .map((payer) => ({
        personId: payer.payerId,
        personName: payer.isViewer ? "you" : payer.payerName,
        isViewer: payer.isViewer,
        currency: payer.currency,
        count: payer.count,
        total: fmtMoney(payer.totalCents, payer.currency),
        totalCents: payer.totalCents,
        rank: payer.rank,
        tied: payer.tied,
        refs: payer.refs.map((ref) => `expense:${ref.id}`),
      })),
  };
  return {
    ok: true,
    result,
    refs,
    rowCount: matchCount,
    error: null,
    subjects: await loadExpenseShares(ctx, subjects),
    coverage: {
      signature: filtersHash(searchArgs, viewerTimeZone(ctx.timeZone)),
      query: args.query ?? "",
      kind: "expense",
      total: matchCount,
      covered: matchCount,
      exhaustive: true,
    },
  };
}

async function summarizeRecords(ctx: ToolContext, args: z.infer<typeof summarizeSchema>): Promise<ToolOutcome> {
  if (args.measure === "paid_by") return summarizePaidBy(ctx, args);
  const searchArgs = summarySearchArgs(args, "all");
  const summaryPlans: PlannedQuery<SummaryPart>[] = [];
  if (args.kind !== "payment") summaryPlans.push(planSummarizeExpenses(ctx, args, searchArgs));
  if (args.kind !== "expense") summaryPlans.push(planSummarizePayments(ctx, args, searchArgs));
  const parts = await executePlannedReads(summaryPlans);
  const byCurrency = new Map<string, { count: number; totalCents: number }>();
  const shareCounts = new Map<string, number>();
  const currencyRefs = new Map<string, string[]>();
  const hits: SummaryHit[] = [];
  let matchCount = 0;
  for (const part of parts) {
    matchCount += part.count;
    hits.push(...part.hits);
    for (const hit of part.hits) {
      const refs = currencyRefs.get(hit.currency) ?? [];
      refs.push(hit.ref);
      currencyRefs.set(hit.currency, refs);
    }
    for (const [currency, entry] of part.byCurrency) {
      const current = byCurrency.get(currency) ?? { count: 0, totalCents: 0 };
      current.count += entry.count;
      current.totalCents += entry.totalCents;
      byCurrency.set(currency, current);
      if (args.measure === "your_share") {
        const shared = part.kind === "payment" ? entry.count : part.shareByCurrency.get(currency) ?? 0;
        shareCounts.set(currency, (shareCounts.get(currency) ?? 0) + shared);
      }
    }
  }
  hits.sort(summarySort);
  const refs = hits.map((hit) => refInfo(
    hit.kind,
    hit.recordId,
    hit.label,
    hit.groupId,
    hit.paymentCounterpartyId ?? null
  ));
  const groupRefs = new Map<string, RefInfo>();
  const personRefs = new Map<string, RefInfo>();
  const accessibleCounterparties = await accessiblePersonIds(
    ctx,
    hits.map((hit) => hit.paymentCounterpartyId).filter((id): id is number => id !== undefined)
  );
  for (const hit of hits) {
    if (hit.groupId !== null && hit.groupName) {
      const info = refInfo("group", hit.groupId, hit.groupName, hit.groupId, undefined, hit.groupName);
      groupRefs.set(info.ref, info);
    }
    if (hit.paymentCounterpartyId !== undefined && hit.paymentCounterpartyName && accessibleCounterparties.has(hit.paymentCounterpartyId)) {
      const info = refInfo("person", hit.paymentCounterpartyId, hit.paymentCounterpartyName, null);
      personRefs.set(info.ref, info);
    }
  }
  refs.push(...groupRefs.values(), ...personRefs.values());
  const rows = [...byCurrency.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([currency, entry]) => ({
    currency,
    count: entry.count,
    total: fmtMoney(entry.totalCents, currency),
    totalCents: entry.totalCents,
  }));
  const measure = args.measure as "total_spend" | "your_share";
  const group = args.groupId !== undefined
    ? { id: args.groupId, name: args.groupId === ctx.groupId ? ctx.groupName : groupRefs.get(`group:${args.groupId}`)?.label ?? "Group" }
    : null;
  const subjects: EvidenceSubject[] = rows.map((entry) => aggregateSubject({
    measure,
    payer: null,
    scope: group ? "group" : "all",
    group,
    currency: entry.currency,
    amountCents: entry.totalCents,
    count: args.measure === "your_share" ? shareCounts.get(entry.currency) ?? entry.count : entry.count,
    records: hits
      .filter((hit) => hit.currency === entry.currency && (measure !== "your_share" || hit.hasShare === true))
      .map(summaryContribution),
  }));
  const groupTotals = new Map<string, { groupId: number; groupName: string; count: number; shared: number; currency: string; totalCents: number; memberRefs: string[] }>();
  for (const hit of hits) {
    if (hit.groupId === null || !hit.groupName) continue;
    const key = `${hit.groupId}|${hit.currency}`;
    const current = groupTotals.get(key) ?? {
      groupId: hit.groupId, groupName: hit.groupName, count: 0, shared: 0, currency: hit.currency, totalCents: 0, memberRefs: [],
    };
    current.count += 1;
    if (hit.hasShare === true) current.shared += 1;
    current.totalCents += hit.measureCents;
    current.memberRefs.push(hit.ref);
    groupTotals.set(key, current);
  }
  for (const entry of groupTotals.values()) {
    subjects.push(aggregateSubject({
      measure,
      payer: null,
      scope: "group",
      group: { id: entry.groupId, name: entry.groupName },
      currency: entry.currency,
      amountCents: entry.totalCents,
      count: args.measure === "your_share" ? entry.shared : entry.count,
      records: hits
        .filter((hit) => hit.groupId === entry.groupId && hit.currency === entry.currency && (measure !== "your_share" || hit.hasShare === true))
        .map(summaryContribution),
    }));
  }
  for (const hit of hits.slice(0, 50)) {
    const title = hit.kind === "expense" ? hit.label.replace(/\s*\([^)]*\)\s*$/, "") : hit.label;
    if (hit.kind === "payment") {
      const payerId = hit.paymentPayerId;
      const recipientId = hit.paymentRecipientId;
      if (!payerId || !recipientId) continue;
      subjects.push(paymentSubject({
        paymentId: hit.recordId,
        title,
        date: hit.date,
        group: hit.groupId !== null && hit.groupName ? { id: hit.groupId, name: hit.groupName } : null,
        currency: hit.currency,
        amountCents: hit.amountCents,
        payer: subjectPerson(ctx, payerId, hit.paymentPayerName ?? `Member ${payerId}`),
        recipient: subjectPerson(ctx, recipientId, hit.paymentRecipientName ?? `Member ${recipientId}`),
        href: hit.href,
      }));
    } else {
      subjects.push(recordSubject({
        recordKind: "expense",
        recordId: hit.recordId,
        title,
        date: hit.date,
        group: hit.groupId !== null && hit.groupName ? { id: hit.groupId, name: hit.groupName } : null,
        currency: hit.currency,
        amountCents: hit.amountCents,
        payer: null,
        shares: [],
        href: hit.href,
        receiptHref: null,
      }));
    }
  }
  const result = {
    ok: true,
    measure: args.measure,
    matchCount,
    exhaustive: true,
    byCurrency: rows,
    sample: hits.slice(0, 20).map((hit) => ({
      ref: hit.ref,
      kind: hit.kind,
      label: hit.label,
      date: hit.date,
      amountCents: hit.amountCents,
      currency: hit.currency,
      href: hit.href,
    })),
  };
  return {
    ok: true,
    result,
    refs,
    rowCount: matchCount,
    error: null,
    subjects: await loadExpenseShares(ctx, subjects),
    coverage: {
      signature: filtersHash(searchArgs, viewerTimeZone(ctx.timeZone)),
      query: args.query ?? "",
      kind: args.kind,
      total: matchCount,
      covered: matchCount,
      exhaustive: true,
    },
  };
}

async function expenseRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT e.id, e.group_id, g.name AS group_name, e.title, e.amount_cents, e.currency,
      e.converted_cents, e.unit_id, gu.name AS unit_name, to_char(e.expense_date, 'YYYY-MM-DD') AS date,
      e.payer_id, p.display_name AS payer_name, p.username AS payer_username, e.category_id, c.name AS category_name,
      e.notes, e.split_method, e.itemized_tax_cents, e.itemized_tip_cents,
      to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    JOIN users p ON p.id = e.payer_id
    JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    WHERE e.id = ${id}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const [shares, items, attachments, comments, edits] = await Promise.all([
    sql`SELECT es.user_id, u.display_name, u.username, es.share_cents, es.raw_input
      FROM expense_shares es JOIN users u ON u.id = es.user_id
      WHERE es.expense_id = ${id} AND EXISTS (
        SELECT 1 FROM expenses e JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
        WHERE e.id = ${id}
      ) ORDER BY es.user_id`,
    sql`SELECT id, name, amount_cents, participant_ids FROM expense_items WHERE expense_id = ${id}
      AND EXISTS (
        SELECT 1 FROM expenses e JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
        WHERE e.id = ${id}
      ) ORDER BY id`,
    sql`SELECT id, filename, mime FROM attachments WHERE expense_id = ${id}
      AND EXISTS (
        SELECT 1 FROM expenses e JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
        WHERE e.id = ${id}
      ) ORDER BY id`,
    sql`SELECT c.id, c.author_id, u.display_name, c.body, c.created_at
      FROM expense_comments c JOIN users u ON u.id = c.author_id
      WHERE c.expense_id = ${id} AND EXISTS (
        SELECT 1 FROM expenses e JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
        WHERE e.id = ${id}
      ) ORDER BY c.id LIMIT 20`,
    sql`SELECT a.id, a.actor_id, u.display_name, a.created_at, a.data
      FROM activity a JOIN users u ON u.id = a.actor_id
      WHERE a.type = 'expense.edited' AND a.data->>'expenseId' = ${String(id)}
        AND EXISTS (
          SELECT 1 FROM expenses e JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
          WHERE e.id = ${id}
        )
      ORDER BY a.id DESC LIMIT 20`,
  ]);
  const groupId = Number(row.group_id);
  const refs = [
    refInfo("expense", id, `${row.title} (${row.date})`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  const participants = [
    { id: Number(row.payer_id), name: String(row.payer_name), username: typeof row.payer_username === "string" ? row.payer_username : null },
    ...shares.map((share) => ({
      id: Number(share.user_id),
      name: String(share.display_name),
      username: typeof share.username === "string" ? share.username : null,
    })),
  ];
  const duplicates = duplicateNames(ctx, participants);
  const asPerson = (participant: { id: number; name: string; username: string | null }): EvidencePerson =>
    evidencePerson({
      id: participant.id,
      name: participant.name,
      username: participant.username ?? ctx.memberUsernames?.get(participant.id) ?? null,
      sameName: duplicates.has(participant.name),
    });
  const shareSubjects: EvidenceShare[] = shares.map((share) => ({
    person: asPerson({
      id: Number(share.user_id),
      name: String(share.display_name),
      username: typeof share.username === "string" ? share.username : null,
    }),
    cents: Number(share.share_cents),
  }));
  const firstAttachment = attachments[0];
  const detailParts: string[] = [];
  if (typeof row.notes === "string" && row.notes.trim()) detailParts.push(`Notes: ${row.notes.trim()}`);
  if (items.length > 0) {
    detailParts.push(`Items: ${items.map((item) => `${item.name} ${fmtMoney(Number(item.amount_cents), String(row.currency))}`).join(", ")}`);
  }
  if (comments.length > 0) {
    detailParts.push(`Comments: ${comments.map((comment) => `${comment.display_name}: ${String(comment.body ?? "")}`).join(" | ")}`);
  }
  const detail = detailParts.join("\n").slice(0, 4_000);
  const subjects: EvidenceSubject[] = [recordSubject({
    recordKind: "expense",
    recordId: id,
    title: String(row.title),
    date: String(row.date),
    group: { id: groupId, name: String(row.group_name) },
    currency: String(row.currency),
    amountCents: Number(row.amount_cents),
    payer: asPerson({
      id: Number(row.payer_id),
      name: String(row.payer_name),
      username: typeof row.payer_username === "string" ? row.payer_username : null,
    }),
    shares: shareSubjects,
    href: `/groups/${groupId}?expense=${id}`,
    receiptHref: firstAttachment ? `/groups/${groupId}?expense=${id}&receipt=${firstAttachment.id}` : null,
    detail,
  })];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "expense",
        id,
        ref: `expense:${id}`,
        groupId,
        groupName: row.group_name,
        title: row.title,
        amountCents: Number(row.amount_cents),
        currency: row.currency,
        convertedCents: Number(row.converted_cents),
        unitId: row.unit_id === null ? null : Number(row.unit_id),
        unitName: row.unit_name ?? null,
        date: row.date,
        payerId: Number(row.payer_id),
        payerName: row.payer_name,
        payerUsername: row.payer_username ?? null,
        categoryId: row.category_id === null ? null : Number(row.category_id),
        categoryName: row.category_name ?? null,
        notes: row.notes,
        splitMethod: row.split_method,
        itemizedTaxCents: Number(row.itemized_tax_cents ?? 0),
        itemizedTipCents: Number(row.itemized_tip_cents ?? 0),
        updatedAt: viewerDateTime(row.updated_at, timeZone),
        shares: shares.map((share) => ({
          userId: Number(share.user_id),
          displayName: share.display_name,
          username: share.username ?? null,
          shareCents: Number(share.share_cents),
          rawInput: share.raw_input === null ? null : Number(share.raw_input),
        })),
        items: items.map((item) => ({
          id: Number(item.id),
          name: item.name,
          amountCents: Number(item.amount_cents),
          participantIds: (item.participant_ids as unknown[]).map(Number),
        })),
        attachments: attachments.map((attachment) => ({ id: Number(attachment.id), filename: attachment.filename, mime: attachment.mime })),
        comments: comments.map((comment) => ({
          id: Number(comment.id),
          authorId: Number(comment.author_id),
          authorName: comment.display_name,
          body: String(comment.body ?? "").slice(0, 2_000),
          createdAt: viewerDateTime(comment.created_at, timeZone),
        })),
        edits: edits.map((edit) => ({
          id: Number(edit.id),
          actorId: Number(edit.actor_id),
          actorName: edit.display_name,
          createdAt: viewerDateTime(edit.created_at, timeZone),
          changes: activityChanges(edit.data),
        })).filter((edit) => edit.changes.length > 0),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects,
  };
}

async function paymentRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const rows = await sql`
    SELECT s.id, s.group_id, g.name AS group_name, s.payer_id, p.display_name AS payer_name, p.username AS payer_username,
      s.recipient_id, r.display_name AS recipient_name, r.username AS recipient_username, s.amount_cents, s.currency,
      s.converted_cents, s.unit_id, gu.name AS unit_name, to_char(s.settled_date, 'YYYY-MM-DD') AS date,
      s.note
    FROM settlements s
    LEFT JOIN groups g ON g.id = s.group_id
    JOIN users p ON p.id = s.payer_id
    JOIN users r ON r.id = s.recipient_id
    LEFT JOIN group_units gu ON gu.id = s.unit_id
    WHERE s.id = ${id}
      AND (
        (s.group_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = s.group_id AND gm.user_id = ${ctx.viewerId}
        ))
        OR (s.group_id IS NULL AND (s.payer_id = ${ctx.viewerId} OR s.recipient_id = ${ctx.viewerId}))
      )`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = row.group_id === null ? null : Number(row.group_id);
  const counterpartyId = Number(row.payer_id) === ctx.viewerId ? Number(row.recipient_id) : Number(row.payer_id);
  const label = paymentLabel({
    viewerId: ctx.viewerId,
    payerId: Number(row.payer_id),
    recipientId: Number(row.recipient_id),
    payerName: String(row.payer_name),
    recipientName: String(row.recipient_name),
    date: String(row.date),
  });
  const refs = groupId === null
    ? [refInfo("payment", id, label, null, counterpartyId)]
    : [
      refInfo("payment", id, label, groupId, undefined, String(row.group_name)),
      refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
    ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "payment",
        id,
        ref: `payment:${id}`,
        groupId,
        groupName: row.group_name ?? null,
        payerId: Number(row.payer_id),
        payerName: row.payer_name,
        recipientId: Number(row.recipient_id),
        recipientName: row.recipient_name,
        amountCents: Number(row.amount_cents),
        currency: row.currency,
        convertedCents: Number(row.converted_cents),
        unitId: row.unit_id === null ? null : Number(row.unit_id),
        unitName: row.unit_name ?? null,
        date: row.date,
        note: row.note,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [paymentSubject({
      paymentId: id,
      title: label,
      date: String(row.date),
      group: groupId === null ? null : { id: groupId, name: String(row.group_name) },
      currency: String(row.currency),
      amountCents: Number(row.amount_cents),
      payer: subjectPerson(ctx, Number(row.payer_id), String(row.payer_name), typeof row.payer_username === "string" ? row.payer_username : null),
      recipient: subjectPerson(ctx, Number(row.recipient_id), String(row.recipient_name), typeof row.recipient_username === "string" ? row.recipient_username : null),
      href: refs[0].href,
    })],
  };
}

async function adjustmentRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT go.id, go.group_id, g.name AS group_name, g.currency, go.title, go.amount_cents,
      to_char(go.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date
    FROM group_obligations go
    JOIN groups g ON g.id = go.group_id
    WHERE go.id = ${id}
      AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${ctx.viewerId})`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const allocations = await sql`
    SELECT goa.side, goa.user_id, u.display_name, goa.share_cents
    FROM group_obligation_allocations goa JOIN users u ON u.id = goa.user_id
    WHERE goa.obligation_id = ${id} AND EXISTS (
      SELECT 1 FROM group_obligations go JOIN group_members gm ON gm.group_id = go.group_id AND gm.user_id = ${ctx.viewerId}
      WHERE go.id = ${id}
    ) ORDER BY goa.side, u.display_name`;
  const groupId = Number(row.group_id);
  const refs = [
    refInfo("adjustment", id, `Adjustment: ${row.title}`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "adjustment",
        id,
        ref: `adjustment:${id}`,
        groupId,
        groupName: row.group_name,
        title: row.title,
        amountCents: Number(row.amount_cents),
        date: viewerDate(row.date, timeZone),
        allocations: allocations.map((allocation) => ({
          side: allocation.side,
          userId: Number(allocation.user_id),
          displayName: allocation.display_name,
          shareCents: Number(allocation.share_cents),
        })),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [recordSubject({
      recordKind: "adjustment",
      recordId: id,
      title: String(row.title),
      date: viewerDate(row.date, timeZone),
      group: { id: groupId, name: String(row.group_name) },
      currency: String(row.currency ?? "USD"),
      amountCents: Number(row.amount_cents),
      payer: null,
      shares: [],
      href: `/groups/${groupId}?tab=balances&adjustment=${id}`,
      receiptHref: null,
    })],
  };
}

async function groupRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const rows = await sql`
    SELECT g.id, g.name, g.currency
    FROM groups g
    WHERE g.id = ${id}
      AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${ctx.viewerId})`;
  if (rows.length === 0) return notAccessible();
  const [members, nets] = await Promise.all([
    sql`SELECT u.id, u.display_name, u.username FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${id} AND EXISTS (
        SELECT 1 FROM group_members me WHERE me.group_id = ${id} AND me.user_id = ${ctx.viewerId}
      ) ORDER BY u.display_name, u.id`,
    sql`SELECT user_id, display_name, net_cents FROM group_balance_rows(${id})
      WHERE EXISTS (
        SELECT 1 FROM group_members me WHERE me.group_id = ${id} AND me.user_id = ${ctx.viewerId}
      ) ORDER BY display_name, user_id`,
  ]);
  const row = rows[0];
  const refs = [refInfo("group", id, String(row.name), id)];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "group",
        id,
        ref: `group:${id}`,
        name: row.name,
        currency: row.currency,
        members: members.map((member) => ({ id: Number(member.id), displayName: member.display_name, username: member.username })),
        nets: nets.map((net) => ({
          userId: Number(net.user_id),
          displayName: net.display_name,
          netCents: Number(net.net_cents),
        })),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function personRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const rows = await sql`
    SELECT u.id, u.display_name, u.username
    FROM users u
    WHERE u.id = ${id} AND u.deleted_at IS NULL AND u.id <> ${ctx.viewerId}
      AND (
        EXISTS (
          SELECT 1 FROM group_members mine
          JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = u.id
          WHERE mine.user_id = ${ctx.viewerId}
        )
        OR EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.user_a = LEAST(${ctx.viewerId}, u.id) AND f.user_b = GREATEST(${ctx.viewerId}, u.id)
        )
      )`;
  if (rows.length === 0) return notAccessible();
  const shared = await sql`
    SELECT g.id, g.name, g.currency
    FROM group_members mine
    JOIN group_members theirs ON theirs.group_id = mine.group_id AND theirs.user_id = ${id}
    JOIN groups g ON g.id = mine.group_id
    WHERE mine.user_id = ${ctx.viewerId}
    ORDER BY g.name`;
  const row = rows[0];
  const refs = [
    refInfo("person", id, String(row.display_name), null),
    ...shared.map((group) => refInfo("group", Number(group.id), String(group.name), Number(group.id))),
  ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "person",
        id,
        ref: `person:${id}`,
        displayName: row.display_name,
        username: row.username,
        sharedGroups: shared.map((group) => ({ id: Number(group.id), name: group.name, currency: group.currency })),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function commentRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT c.id, c.expense_id, c.author_id, u.display_name AS author_name, c.body,
      to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
      e.title AS expense_title, e.group_id, g.name AS group_name
    FROM expense_comments c
    JOIN expenses e ON e.id = c.expense_id
    JOIN groups g ON g.id = e.group_id
    JOIN users u ON u.id = c.author_id
    JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
    WHERE c.id = ${id}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = Number(row.group_id);
  const expenseId = Number(row.expense_id);
  const refs = [
    refInfo("comment", id, `Comment on ${row.expense_title}`, groupId, undefined, String(row.group_name), { expenseId }),
    refInfo("expense", expenseId, `${row.expense_title}`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  const date = viewerDate(row.created_at, timeZone);
  const detail = `${String(row.author_name)} commented on ${String(row.expense_title)}${date ? ` on ${date}` : ""}: "${String(row.body ?? "").slice(0, 2_000)}"`;
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "comment",
        id,
        ref: `comment:${id}`,
        groupId,
        groupName: row.group_name,
        expenseId,
        expenseTitle: row.expense_title,
        authorId: Number(row.author_id),
        authorName: row.author_name,
        body: String(row.body ?? "").slice(0, 2_000),
        createdAt: viewerDateTime(row.created_at, timeZone),
        untrusted: true,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [recordSubject({
      recordKind: "comment",
      recordId: id,
      title: `Comment on ${row.expense_title}`,
      date,
      group: { id: groupId, name: String(row.group_name) },
      currency: "",
      amountCents: 0,
      payer: null,
      shares: [],
      href: `/groups/${groupId}?expense=${expenseId}&comment=${id}`,
      receiptHref: null,
      detail,
    })],
  };
}

async function receiptRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT a.id, a.expense_id, a.filename, a.mime, length(a.data) AS size_bytes,
      to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
      e.title AS expense_title, e.group_id, g.name AS group_name
    FROM attachments a
    JOIN expenses e ON e.id = a.expense_id
    JOIN groups g ON g.id = e.group_id
    JOIN group_members gm ON gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId}
    WHERE a.id = ${id}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = Number(row.group_id);
  const expenseId = Number(row.expense_id);
  const refs = [
    refInfo("receipt", id, `Receipt · ${row.filename}`, groupId, undefined, String(row.group_name), { expenseId }),
    refInfo("expense", expenseId, `${row.expense_title}`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  const date = viewerDate(row.created_at, timeZone);
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "receipt",
        id,
        ref: `receipt:${id}`,
        groupId,
        groupName: row.group_name,
        expenseId,
        expenseTitle: row.expense_title,
        filename: row.filename,
        mime: row.mime,
        sizeBytes: Number(row.size_bytes),
        createdAt: viewerDateTime(row.created_at, timeZone),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [recordSubject({
      recordKind: "receipt",
      recordId: id,
      title: `Receipt · ${row.filename}`,
      date,
      group: { id: groupId, name: String(row.group_name) },
      currency: "",
      amountCents: 0,
      payer: null,
      shares: [],
      href: `/groups/${groupId}?expense=${expenseId}&receipt=${id}`,
      receiptHref: null,
      detail: `Receipt ${String(row.filename)} for ${String(row.expense_title)}${date ? ` on ${date}` : ""}`,
    })],
  };
}

async function messageRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT m.id, m.channel, m.group_id, g.name AS group_name, m.sender_id, s.display_name AS sender_name,
      m.body, to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
      CASE WHEN m.channel = 'dm' THEN CASE WHEN m.dm_a = ${ctx.viewerId} THEN m.dm_b ELSE m.dm_a END END AS friend_id,
      other.display_name AS friend_name
    FROM messages m
    JOIN users s ON s.id = m.sender_id
    LEFT JOIN groups g ON g.id = m.group_id
    LEFT JOIN users other ON other.id = CASE WHEN m.channel = 'dm'
      THEN CASE WHEN m.dm_a = ${ctx.viewerId} THEN m.dm_b ELSE m.dm_a END END
    WHERE m.id = ${id}
      AND (
        (m.channel = 'group' AND EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = m.group_id AND gm.user_id = ${ctx.viewerId}
        ))
        OR (m.channel = 'dm' AND (m.dm_a = ${ctx.viewerId} OR m.dm_b = ${ctx.viewerId})
          AND EXISTS (SELECT 1 FROM friendships f WHERE f.user_a = m.dm_a AND f.user_b = m.dm_b))
      )`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = row.group_id === null ? null : Number(row.group_id);
  const friendId = row.friend_id === null ? null : Number(row.friend_id);
  const label = groupId !== null
    ? `Message in ${row.group_name}`
    : `Message with ${row.friend_name}`;
  const messageDate = viewerDate(row.created_at, timeZone);
  const refs = groupId === null
    ? [refInfo("message", id, label, null, undefined, null, { friendId })]
    : [
      refInfo("message", id, label, groupId, undefined, String(row.group_name)),
      refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
    ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "message",
        id,
        ref: `message:${id}`,
        channel: row.channel,
        groupId,
        groupName: row.group_name ?? null,
        friendId,
        friendName: row.friend_name ?? null,
        senderId: Number(row.sender_id),
        senderName: row.sender_name,
        body: String(row.body ?? "").slice(0, 4_000),
        createdAt: viewerDateTime(row.created_at, timeZone),
        untrusted: true,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [recordSubject({
      recordKind: "message",
      recordId: id,
      title: label,
      date: messageDate,
      group: groupId !== null ? { id: groupId, name: String(row.group_name) } : null,
      currency: "",
      amountCents: 0,
      payer: null,
      shares: [],
      href: groupId !== null ? `/groups/${groupId}?message=${id}` : `/chat/${friendId}?message=${id}`,
      receiptHref: null,
      detail: `${String(row.sender_name)}${messageDate ? ` on ${messageDate}` : ""}: "${String(row.body ?? "").slice(0, 4_000)}"`,
    })],
  };
}

async function recurringRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT r.id, r.group_id, g.name AS group_name, r.title, r.amount_cents, r.currency,
      r.payer_id, p.display_name AS payer_name, r.category_id, c.name AS category_name,
      r.participant_ids, r.notes, r.cadence, to_char(r.next_date, 'YYYY-MM-DD') AS date, r.anchor_day, r.active,
      r.unit_id, gu.name AS unit_name,
      to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    FROM recurring_expenses r
    JOIN groups g ON g.id = r.group_id
    JOIN users p ON p.id = r.payer_id
    JOIN group_members me ON me.group_id = r.group_id AND me.user_id = ${ctx.viewerId}
    LEFT JOIN categories c ON c.id = r.category_id
    LEFT JOIN group_units gu ON gu.id = r.unit_id
    WHERE r.id = ${id}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = Number(row.group_id);
  const refs = [
    refInfo("recurring", id, `${row.title} (recurring)`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "recurring",
        id,
        ref: `recurring:${id}`,
        groupId,
        groupName: row.group_name,
        title: row.title,
        amountCents: Number(row.amount_cents),
        currency: row.currency,
        payerId: Number(row.payer_id),
        payerName: row.payer_name,
        categoryId: row.category_id === null ? null : Number(row.category_id),
        categoryName: row.category_name ?? null,
        participantIds: ((row.participant_ids as unknown[] | null) ?? []).map(Number),
        notes: String(row.notes ?? "").slice(0, 2_000),
        cadence: row.cadence,
        nextDate: row.date,
        anchorDay: row.anchor_day === null ? null : Number(row.anchor_day),
        active: Boolean(row.active),
        unitId: row.unit_id === null ? null : Number(row.unit_id),
        unitName: row.unit_name ?? null,
        updatedAt: viewerDateTime(row.updated_at, timeZone),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function unitRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT u.id, u.group_id, g.name AS group_name, u.name,
      to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM group_units u
    JOIN groups g ON g.id = u.group_id
    JOIN group_members gm ON gm.group_id = u.group_id AND gm.user_id = ${ctx.viewerId}
    WHERE u.id = ${id}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = Number(row.group_id);
  const refs = [
    refInfo("unit", id, `${row.name} (unit)`, groupId, undefined, String(row.group_name)),
    refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
  ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "unit",
        id,
        ref: `unit:${id}`,
        groupId,
        groupName: row.group_name,
        name: row.name,
        createdAt: viewerDateTime(row.created_at, timeZone),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function activityRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT a.id, a.group_id, g.name AS group_name, a.actor_id, u.display_name AS actor_name,
      a.type, a.summary, a.data,
      to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM activity a
    JOIN users u ON u.id = a.actor_id
    LEFT JOIN groups g ON g.id = a.group_id
    WHERE a.id = ${id}
      AND (
        (a.group_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM group_members gm WHERE gm.group_id = a.group_id AND gm.user_id = ${ctx.viewerId}
        ))
        OR (a.group_id IS NULL AND (a.actor_id = ${ctx.viewerId} OR a.data->'visibleUserIds' ? ${ctx.viewerId}::text))
      )`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = row.group_id === null ? null : Number(row.group_id);
  const refs = groupId === null
    ? [refInfo("activity", id, "Activity", null)]
    : [
      refInfo("activity", id, `Activity in ${row.group_name}`, groupId, undefined, String(row.group_name)),
      refInfo("group", groupId, String(row.group_name), groupId, undefined, String(row.group_name)),
    ];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "activity",
        id,
        ref: `activity:${id}`,
        groupId,
        groupName: row.group_name ?? null,
        type: row.type,
        summary: String(row.summary ?? "").slice(0, 2_000),
        actionText: activityActionText({ summary: String(row.summary), actorName: String(row.actor_name), data: row.data }),
        actorId: Number(row.actor_id),
        actorName: row.actor_name,
        createdAt: viewerDateTime(row.created_at, timeZone),
        untrusted: true,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function notificationRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT n.id, n.group_id, g.name AS group_name, n.category, n.type, n.title, n.body, n.read_at,
      to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM notifications n
    LEFT JOIN groups g ON g.id = n.group_id
    WHERE n.id = ${id} AND n.user_id = ${ctx.viewerId} AND notification_visible(n)`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = row.group_id === null ? null : Number(row.group_id);
  const refs = [refInfo("notification", id, String(row.title), null, undefined, row.group_name ?? null)];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "notification",
        id,
        ref: `notification:${id}`,
        groupId,
        groupName: row.group_name ?? null,
        category: row.category,
        type: row.type,
        title: row.title,
        body: String(row.body ?? "").slice(0, 1_000),
        read: row.read_at !== null,
        createdAt: viewerDateTime(row.created_at, timeZone),
        untrusted: true,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function nudgeRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT n.id, n.group_id, g.name AS group_name, n.from_id, u.display_name AS from_name, n.note, n.seen_at,
      to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM nudges n
    JOIN users u ON u.id = n.from_id
    LEFT JOIN groups g ON g.id = n.group_id
    WHERE n.id = ${id} AND n.to_id = ${ctx.viewerId}`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const groupId = row.group_id === null ? null : Number(row.group_id);
  const refs = [refInfo("nudge", id, `Nudge from ${row.from_name}`, null, undefined, row.group_name ?? null)];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "nudge",
        id,
        ref: `nudge:${id}`,
        groupId,
        groupName: row.group_name ?? null,
        fromId: Number(row.from_id),
        fromName: row.from_name,
        note: String(row.note ?? "").slice(0, 500),
        seen: row.seen_at !== null,
        createdAt: viewerDateTime(row.created_at, timeZone),
        untrusted: true,
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function friendRequestRecord(ctx: ToolContext, id: number): Promise<ToolOutcome> {
  const timeZone = viewerTimeZone(ctx.timeZone);
  const rows = await sql`
    SELECT fr.id, fr.from_id, fr.to_id, u.id AS other_id, u.display_name, u.username,
      CASE WHEN fr.to_id = ${ctx.viewerId} THEN 'incoming' ELSE 'outgoing' END AS direction,
      to_char(fr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
    FROM friend_requests fr
    JOIN users u ON u.id = CASE WHEN fr.to_id = ${ctx.viewerId} THEN fr.from_id ELSE fr.to_id END
    WHERE fr.id = ${id} AND (fr.from_id = ${ctx.viewerId} OR fr.to_id = ${ctx.viewerId})`;
  if (rows.length === 0) return notAccessible();
  const row = rows[0];
  const direction = String(row.direction);
  const refs = [refInfo("friend_request", id, direction === "incoming"
    ? `Friend request from ${row.display_name}`
    : `Friend request to ${row.display_name}`, null)];
  return {
    ok: true,
    result: {
      ok: true,
      record: {
        kind: "friend_request",
        id,
        ref: `friend_request:${id}`,
        direction,
        otherId: Number(row.other_id),
        displayName: row.display_name,
        username: row.username,
        createdAt: viewerDateTime(row.created_at, timeZone),
      },
      refs,
    },
    refs,
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

function notAccessible(): ToolOutcome {
  return {
    ok: false,
    result: { ok: false, error: "Record not found or not accessible." },
    refs: [],
    rowCount: 0,
    error: "Record not found or not accessible.",
    subjects: [],
  };
}

async function getRecord(ctx: ToolContext, args: z.infer<typeof recordSchema>): Promise<ToolOutcome> {
  const parsed = parseRef(args.ref);
  if (!parsed) return notAccessible();
  if (parsed.kind === "expense") return expenseRecord(ctx, parsed.id);
  if (parsed.kind === "payment") return paymentRecord(ctx, parsed.id);
  if (parsed.kind === "adjustment") return adjustmentRecord(ctx, parsed.id);
  if (parsed.kind === "group") return groupRecord(ctx, parsed.id);
  if (parsed.kind === "person") return personRecord(ctx, parsed.id);
  if (parsed.kind === "comment") return commentRecord(ctx, parsed.id);
  if (parsed.kind === "receipt") return receiptRecord(ctx, parsed.id);
  if (parsed.kind === "message") return messageRecord(ctx, parsed.id);
  if (parsed.kind === "recurring") return recurringRecord(ctx, parsed.id);
  if (parsed.kind === "unit") return unitRecord(ctx, parsed.id);
  if (parsed.kind === "activity") return activityRecord(ctx, parsed.id);
  if (parsed.kind === "notification") return notificationRecord(ctx, parsed.id);
  if (parsed.kind === "nudge") return nudgeRecord(ctx, parsed.id);
  return friendRequestRecord(ctx, parsed.id);
}

function addCurrencyTotal(
  totals: Map<string, { amountCents: number; people: Set<number> }>,
  currency: string,
  amountCents: number,
  personId: number
) {
  const entry = totals.get(currency) ?? { amountCents: 0, people: new Set<number>() };
  entry.amountCents += amountCents;
  entry.people.add(personId);
  totals.set(currency, entry);
}

function acrossGroupNets(obligations: FriendObligation[]): Map<string, number> {
  const nets = new Map<string, number>();
  for (const obligation of obligations) {
    if (obligation.kind === "unit" || obligation.netCents === 0) continue;
    nets.set(obligation.currency, (nets.get(obligation.currency) ?? 0) + obligation.netCents);
  }
  return nets;
}

function currencyTotals(totals: Map<string, { amountCents: number; people: Set<number> }>) {
  return [...totals.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([currency, entry]) => ({
      currency,
      amountCents: entry.amountCents,
      peopleCount: entry.people.size,
    }));
}

async function outsideBalanceContributions(viewerId: number, friendId: number): Promise<EvidenceContribution[]> {
  const [payments, expenses] = await Promise.all([
    sql`SELECT s.id, s.payer_id, p.display_name AS payer_name, s.recipient_id, r.display_name AS recipient_name,
        s.converted_cents, s.currency, to_char(s.settled_date, 'YYYY-MM-DD') AS date
      FROM settlements s
      JOIN users p ON p.id = s.payer_id
      JOIN users r ON r.id = s.recipient_id
      WHERE s.group_id IS NULL
        AND ((s.payer_id = ${viewerId} AND s.recipient_id = ${friendId})
          OR (s.payer_id = ${friendId} AND s.recipient_id = ${viewerId}))
      ORDER BY s.settled_date, s.id LIMIT 20`,
    sql`SELECT e.id, e.title, e.payer_id, e.converted_cents, e.currency, to_char(e.expense_date, 'YYYY-MM-DD') AS date,
        ARRAY(SELECT es.user_id FROM expense_shares es WHERE es.expense_id = e.id) AS share_user_ids,
        (SELECT es.share_cents FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${viewerId}) AS viewer_share_cents,
        (SELECT es.share_cents FROM expense_shares es WHERE es.expense_id = e.id AND es.user_id = ${friendId}) AS friend_share_cents
      FROM expenses e
      WHERE e.group_id IS NULL AND (e.payer_id = ${viewerId} OR e.payer_id = ${friendId})
      ORDER BY e.expense_date, e.id LIMIT 20`,
  ]);
  const out: EvidenceContribution[] = [];
  for (const row of payments) {
    const outgoing = Number(row.payer_id) === viewerId;
    const name = outgoing ? String(row.recipient_name) : String(row.payer_name);
    out.push({
      kind: "payment",
      recordId: Number(row.id),
      title: `${outgoing ? "Payment to" : "Payment from"} ${name}`,
      href: `/people/${friendId}?payment=${Number(row.id)}`,
      amountCents: Number(row.converted_cents),
      currency: String(row.currency),
      date: String(row.date),
      payerId: Number(row.payer_id),
      recipientId: Number(row.recipient_id),
      viewerId,
      counterpartyId: friendId,
      effectCents: outgoing ? -Number(row.converted_cents) : Number(row.converted_cents),
    });
  }
  for (const row of expenses) {
    const shareUserIds = Array.isArray(row.share_user_ids)
      ? row.share_user_ids.map(Number)
      : typeof row.share_user_ids === "string"
        ? row.share_user_ids.replace(/[{}]/g, "").split(",").map(Number).filter((id) => id > 0)
        : [];
    const payerId = Number(row.payer_id);
    const contributes = (payerId === viewerId && shareUserIds.includes(friendId)) ||
      (payerId === friendId && shareUserIds.includes(viewerId));
    if (!contributes) continue;
    out.push({
      kind: "expense",
      recordId: Number(row.id),
      title: String(row.title),
      href: refInfo("expense", Number(row.id), String(row.title), null).href,
      amountCents: Number(row.converted_cents),
      currency: String(row.currency),
      date: String(row.date),
      payerId,
      viewerId,
      counterpartyId: friendId,
      viewerShareCents: Number(row.viewer_share_cents ?? 0),
      counterpartyShareCents: Number(row.friend_share_cents ?? 0),
      effectCents: payerId === viewerId ? -Number(row.friend_share_cents ?? 0) : Number(row.viewer_share_cents ?? 0),
    });
  }
  return out;
}

async function getBalances(ctx: ToolContext): Promise<ToolOutcome> {
  const byFriend = await friendObligations(ctx.viewerId);
  const friendIds = [...byFriend.keys()];
  const users = friendIds.length === 0
    ? []
    : await sql`SELECT id, display_name, username FROM users WHERE id = ANY(${friendIds}::bigint[])`;
  const names = new Map(users.map((user) => [Number(user.id), String(user.display_name)]));
  const groupObligations: Record<string, unknown>[] = [];
  const unitObligations: Record<string, unknown>[] = [];
  const oweTotals = new Map<string, { amountCents: number; people: Set<number> }>();
  const owedByTotals = new Map<string, { amountCents: number; people: Set<number> }>();
  const across = new Map<string, { personId: number; name: string; currency: string; netCents: number }>();
  const refs: RefInfo[] = [];
  for (const [friendId, obligations] of byFriend.entries()) {
    const name = names.get(friendId) ?? `Member ${friendId}`;
    refs.push(refInfo("person", friendId, name, null));
    for (const obligation of obligations) {
      if (obligation.kind === "unit") {
        unitObligations.push({
          personId: friendId,
          name,
          groupId: obligation.groupId,
          groupName: obligation.groupId === null ? "Outside groups" : obligation.groupName,
          currency: obligation.currency,
          netCents: obligation.netCents,
          unitId: obligation.unitId ?? null,
          unitName: obligation.unitName ?? null,
          direction: obligation.netCents > 0 ? "owes_you" : obligation.netCents < 0 ? "you_owe" : "settled",
        });
        continue;
      }
      if (obligation.netCents === 0) continue;
      const direction = obligation.netCents > 0 ? "owes_you" : "you_owe";
      const amountCents = Math.abs(obligation.netCents);
      groupObligations.push({
        personId: friendId,
        name,
        groupId: obligation.groupId,
        groupName: obligation.groupId === null ? "Outside groups" : obligation.groupName,
        currency: obligation.currency,
        amountCents,
        direction,
      });
      addCurrencyTotal(
        direction === "you_owe" ? oweTotals : owedByTotals,
        obligation.currency,
        amountCents,
        friendId
      );
    }
    for (const [currency, netCents] of acrossGroupNets(obligations).entries()) {
      const key = `${friendId}:${currency}`;
      const net = across.get(key) ?? { personId: friendId, name, currency, netCents: 0 };
      net.netCents += netCents;
      across.set(key, net);
    }
  }
  groupObligations.sort((left, right) =>
    String(left.groupName ?? "").localeCompare(String(right.groupName ?? "")) ||
    Number(left.groupId ?? 0) - Number(right.groupId ?? 0) ||
    String(left.name).localeCompare(String(right.name))
  );
  const acrossGroups = [...across.values()]
    .filter((entry) => entry.netCents !== 0)
    .sort((left, right) => left.name.localeCompare(right.name) || left.currency.localeCompare(right.currency))
    .map((entry) => ({
      personId: entry.personId,
      name: entry.name,
      currency: entry.currency,
      netCents: entry.netCents,
      amountCents: Math.abs(entry.netCents),
      direction: entry.netCents > 0 ? "owes_you" : "you_owe",
      informationalOnly: true,
      note: "Not a payment due. Groups settle separately; this is only a cross-group net.",
    }));
  const groupRows = await sql`
    SELECT g.id, g.name, g.currency, b.net_cents
    FROM groups g
    JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ${ctx.viewerId}
    CROSS JOIN LATERAL group_balance_rows(g.id) b
    WHERE b.user_id = ${ctx.viewerId}
    ORDER BY g.name, g.id`;
  for (const row of groupRows) refs.push(refInfo("group", Number(row.id), String(row.name), Number(row.id)));
  const groupNets = groupRows.map((row) => ({
    groupId: Number(row.id),
    groupName: row.name,
    currency: row.currency,
    netCents: Number(row.net_cents),
  }));
  const duplicates = duplicateNames(
    ctx,
    groupObligations.map((entry) => ({ id: Number(entry.personId), name: String(entry.name) }))
  );
  const usernames = new Map(users.map((user) => [
    Number(user.id),
    typeof user.username === "string" ? user.username : ctx.memberUsernames?.get(Number(user.id)) ?? null,
  ]));
  const missingUsernames = groupObligations
    .filter((entry) => duplicates.has(String(entry.name)) && !usernames.get(Number(entry.personId)))
    .map((entry) => Number(entry.personId));
  if (missingUsernames.length > 0) {
    const rows = (await sql`
      SELECT id, username FROM users
      WHERE id = ANY(${missingUsernames}::bigint[]) AND username IS NOT NULL`) ?? [];
    for (const row of rows) usernames.set(Number(row.id), String(row.username));
  }
  const subjects: EvidenceSubject[] = [];
  for (const entry of groupObligations) {
    const personId = Number(entry.personId);
    const name = String(entry.name);
    const groupId = entry.groupId === null ? null : Number(entry.groupId);
    const groupName = entry.groupName === null ? null : String(entry.groupName);
    subjects.push(balanceSubject({
      person: evidencePerson({
        id: personId,
        name,
        username: usernames.get(personId) ?? null,
        sameName: duplicates.has(name),
      }),
      scope: groupId === null ? "outside_groups" : "group",
      group: groupId !== null ? { id: groupId, name: groupName ?? "Group" } : null,
      currency: String(entry.currency),
      direction: entry.direction as "you_owe" | "owes_you",
      amountCents: Number(entry.amountCents),
      contributing: groupId === null ? await outsideBalanceContributions(ctx.viewerId, personId) : [],
    }));
  }
  for (const total of currencyTotals(oweTotals)) {
    subjects.push(aggregateSubject({
      measure: "you_owe_total",
      payer: null,
      scope: "all",
      group: null,
      currency: total.currency,
      amountCents: total.amountCents,
      count: total.peopleCount,
    }));
  }
  for (const total of currencyTotals(owedByTotals)) {
    subjects.push(aggregateSubject({
      measure: "owed_to_you_total",
      payer: null,
      scope: "all",
      group: null,
      currency: total.currency,
      amountCents: total.amountCents,
      count: total.peopleCount,
    }));
  }
  return {
    ok: true,
    result: {
      ok: true,
      viewerId: ctx.viewerId,
      groupObligations,
      unitObligations,
      totals: {
        youOwe: currencyTotals(oweTotals),
        owedToYou: currencyTotals(owedByTotals),
      },
      acrossGroups,
      groupNets,
      refs,
    },
    refs,
    rowCount: groupObligations.length + unitObligations.length + groupNets.length,
    error: null,
    subjects,
  };
}

function linkRefs(trace: Awaited<ReturnType<typeof computeCanonicalDebtTrace>>, personId: number): RefInfo[] {
  const refs: RefInfo[] = [refInfo("person", personId, trace.counterpartyName, null)];
  for (const group of trace.groups) {
    for (const link of group.links) {
      const parsed = storedLinkRef(link);
      if (!parsed) continue;
      if (parsed.kind === "balances") {
        refs.push(refInfo("group", parsed.groupId ?? group.groupId, link.label, parsed.groupId ?? group.groupId, undefined, group.groupName));
      } else if (parsed.kind === "person") {
        refs.push(refInfo("person", parsed.id, link.label, null));
      } else {
        refs.push(refInfo(parsed.kind, parsed.id, link.label, parsed.groupId, undefined, group.groupName));
      }
    }
    for (const expense of group.viewerLedger.expenses) {
      refs.push(refInfo("expense", expense.id, `${expense.title} (${expense.date})`, group.groupId, undefined, group.groupName));
    }
    for (const payment of group.viewerLedger.payments) {
      refs.push(refInfo("payment", payment.id, `Payment (${payment.date})`, group.groupId, undefined, group.groupName));
    }
    for (const adjustment of group.viewerLedger.adjustments) {
      refs.push(refInfo("adjustment", adjustment.id, `Adjustment: ${adjustment.title}`, group.groupId, undefined, group.groupName));
    }
  }
  for (const payment of trace.directPayments) {
    refs.push(refInfo(
      "payment",
      payment.id,
      `${payment.payerId === trace.viewerId ? "Payment to" : "Payment from"} ${payment.payerId === trace.viewerId ? payment.recipientName : payment.payerName} (${shortDate(payment.date)})`,
      null,
      payment.payerId === trace.viewerId ? payment.recipientId : payment.payerId
    ));
  }
  const seen = new Set<string>();
  return refs.filter((ref) => {
    if (seen.has(ref.ref)) return false;
    seen.add(ref.ref);
    return true;
  });
}

async function explainLedger(ctx: ToolContext, args: z.infer<typeof ledgerSchema>): Promise<ToolOutcome> {
  const trace = await computeCanonicalDebtTrace({
    viewerId: ctx.viewerId,
    counterpartyId: args.personId,
    groupId: args.groupId ?? null,
  });
  const refs = linkRefs(trace, args.personId);
  const tracePartial = trace.partialCoverage === true;
  const groups = trace.groups.slice(0, 20).map((group) => ({
    groupId: group.groupId,
    groupName: group.groupName,
    currency: group.currency,
    direction: group.direction,
    canonicalTransferCents: group.canonicalTransferCents,
    canonicalSignedCents: group.canonicalSignedCents,
    viewerGroupNetCents: group.viewerGroupNetCents,
    counterpartyGroupNetCents: group.counterpartyGroupNetCents,
    directBilateralNetCents: group.directBilateralNetCents,
    nettingDeltaCents: group.nettingDeltaCents,
    driftCents: group.driftCents,
    incompleteAttribution: group.incompleteAttribution,
    partialCoverage: group.partialCoverage === true,
    coverage: group.coverage ?? {
      expensesListed: group.expenses.length,
      expensesTotal: group.expenses.length,
    },
    attributionDisclosures: group.attributionDisclosures,
    roundingNote: group.roundingNote,
    expenses: group.expenses.slice(0, 50),
    expenseRefs: group.expenses.slice(0, 50).map((expense) => ({ ref: `expense:${expense.id}`, id: expense.id })),
    expensesShown: Math.min(50, group.expenses.length),
    expenseCount: group.expenses.length,
    repayments: group.repayments.slice(0, 50),
    repaymentRefs: group.repayments.slice(0, 50).map((repayment) => ({ ref: `payment:${repayment.id}`, id: repayment.id })),
    repaymentsShown: Math.min(50, group.repayments.length),
    repaymentCount: group.repayments.length,
    adjustments: group.adjustments.slice(0, 50),
    adjustmentRefs: group.adjustments.slice(0, 50).map((adjustment) => ({ ref: `adjustment:${adjustment.id}`, id: adjustment.id })),
    adjustmentsShown: Math.min(50, group.adjustments.length),
    adjustmentCount: group.adjustments.length,
    partial: tracePartial || group.partialCoverage === true ||
      group.expenses.length > 50 || group.repayments.length > 50 || group.adjustments.length > 50,
    viewerLedger: {
      ...group.viewerLedger,
      expenses: group.viewerLedger.expenses.slice(0, 50),
      expenseRefs: group.viewerLedger.expenses.slice(0, 50).map((expense) => ({ ref: `expense:${expense.id}`, id: expense.id })),
      expensesShown: Math.min(50, group.viewerLedger.expenses.length),
      expenseCount: group.viewerLedger.expenses.length,
      payments: group.viewerLedger.payments.slice(0, 50),
      paymentRefs: group.viewerLedger.payments.slice(0, 50).map((payment) => ({ ref: `payment:${payment.id}`, id: payment.id })),
      paymentsShown: Math.min(50, group.viewerLedger.payments.length),
      paymentCount: group.viewerLedger.payments.length,
      adjustments: group.viewerLedger.adjustments.slice(0, 50),
      adjustmentRefs: group.viewerLedger.adjustments.slice(0, 50).map((adjustment) => ({ ref: `adjustment:${adjustment.id}`, id: adjustment.id })),
      adjustmentsShown: Math.min(50, group.viewerLedger.adjustments.length),
      adjustmentCount: group.viewerLedger.adjustments.length,
      partial: tracePartial || group.partialCoverage === true ||
        group.viewerLedger.expenses.length > 50 || group.viewerLedger.payments.length > 50 || group.viewerLedger.adjustments.length > 50,
    },
  }));
  const subjects: EvidenceSubject[] = [];
  for (const group of trace.groups) {
    if (group.canonicalTransferCents === 0) continue;
    const direction = group.direction === "viewer_owes_counterparty"
      ? "you_owe" as const
      : group.direction === "counterparty_owes_viewer"
        ? "owes_you" as const
        : "settled" as const;
    const contributing: EvidenceContribution[] = [];
    for (const expense of group.expenses) {
      contributing.push({
        kind: "expense",
        recordId: expense.id,
        title: expense.title,
        href: `/groups/${group.groupId}?expense=${expense.id}`,
        amountCents: expense.convertedCents,
        currency: group.currency,
        date: expense.date,
        payerId: expense.payerId,
        viewerId: ctx.viewerId,
        counterpartyId: trace.counterpartyId,
        viewerShareCents: expense.viewerShareCents,
        counterpartyShareCents: expense.counterpartyShareCents,
        effectCents: expense.payerId === ctx.viewerId ? -expense.counterpartyShareCents : expense.viewerShareCents,
      });
    }
    for (const payment of group.repayments) {
      contributing.push({
        kind: "payment",
        recordId: payment.id,
        title: "Payment",
        href: `/groups/${group.groupId}?tab=balances&payment=${payment.id}`,
        amountCents: payment.convertedCents,
        currency: group.currency,
        date: payment.date,
        payerId: payment.payerId,
        recipientId: payment.recipientId,
        viewerId: ctx.viewerId,
        counterpartyId: trace.counterpartyId,
        effectCents: payment.payerId === ctx.viewerId ? -payment.convertedCents : payment.convertedCents,
      });
    }
    for (const adjustment of group.adjustments) {
      contributing.push({
        kind: "adjustment",
        recordId: adjustment.id,
        title: `Adjustment: ${adjustment.title}`,
        href: `/groups/${group.groupId}?tab=balances&adjustment=${adjustment.id}`,
        amountCents: Math.abs(adjustment.viewerCents),
        currency: group.currency,
        viewerId: ctx.viewerId,
        counterpartyId: trace.counterpartyId,
        effectCents: -adjustment.viewerCents,
      });
    }
    subjects.push(balanceSubject({
      person: subjectPerson(ctx, trace.counterpartyId, trace.counterpartyName),
      scope: "group",
      group: { id: group.groupId, name: group.groupName },
      currency: group.currency,
      direction,
      amountCents: group.canonicalTransferCents,
      contributing,
      recordsTotal: (group.coverage?.expensesTotal ?? group.expenses.length) + group.repayments.length + group.adjustments.length,
      nettingDeltaCents: group.nettingDeltaCents,
      driftCents: group.driftCents,
      partialCoverage: group.partialCoverage === true || trace.partialCoverage === true,
      simplified: group.nettingDeltaCents !== 0,
    }));
  }
  const directByCurrency = new Map<string, { netCents: number; contributions: EvidenceContribution[] }>();
  for (const payment of trace.directPayments) {
    const counterpartyId = payment.payerId === trace.viewerId ? payment.recipientId : payment.payerId;
    const current = directByCurrency.get(payment.currency) ?? { netCents: 0, contributions: [] };
    current.netCents += payment.payerId === trace.viewerId ? payment.cents : -payment.cents;
    current.contributions.push({
      kind: "payment",
      recordId: payment.id,
      title: `${payment.payerId === trace.viewerId ? "Payment to" : "Payment from"} ${payment.payerId === trace.viewerId ? payment.recipientName : payment.payerName}`,
      href: `/people/${counterpartyId}?payment=${payment.id}`,
      amountCents: payment.cents,
      currency: payment.currency,
      date: shortDate(payment.date),
      payerId: payment.payerId,
      recipientId: payment.recipientId,
      viewerId: trace.viewerId,
      counterpartyId,
      effectCents: payment.payerId === trace.viewerId ? -payment.cents : payment.cents,
    });
    directByCurrency.set(payment.currency, current);
  }
  for (const [currency, entry] of directByCurrency.entries()) {
    if (entry.netCents === 0) continue;
    subjects.push(balanceSubject({
      person: subjectPerson(ctx, trace.counterpartyId, trace.counterpartyName),
      scope: "outside_groups",
      group: null,
      currency,
      direction: entry.netCents > 0 ? "owes_you" : "you_owe",
      amountCents: Math.abs(entry.netCents),
      contributing: entry.contributions,
    }));
  }
  return {
    ok: true,
    result: {
      ok: true,
      viewerId: trace.viewerId,
      counterpartyId: trace.counterpartyId,
      counterpartyName: trace.counterpartyName,
      groups,
      groupCount: trace.groups.length,
      directPayments: trace.directPayments.slice(0, 50).map((payment) => ({ ...payment, ref: `payment:${payment.id}` })),
      directPaymentCount: trace.directPayments.length,
      partialCoverage: tracePartial || groups.some((group) => group.partial),
      coverage: trace.coverage ?? {
        groupsListed: trace.groups.length,
        groupsTotal: trace.groups.length,
        directPaymentsListed: trace.directPayments.length,
        directPaymentsTotal: trace.directPayments.length,
      },
      disclosures: trace.disclosures ?? [],
      refs,
    },
    refs,
    rowCount: trace.groups.length + trace.directPayments.length,
    error: null,
    subjects,
  };
}

interface HypotheticalGroup {
  id: number;
  name: string;
  currency: string;
  nets: Map<number, number>;
  names: Map<number, string>;
}

function viewerObligations(group: HypotheticalGroup, viewerId: number) {
  const plan = simplifyDebts(group.nets);
  return plan
    .filter((entry) => entry.from === viewerId || entry.to === viewerId)
    .map((transfer) => {
      const personId = transfer.from === viewerId ? transfer.to : transfer.from;
      return {
        groupId: group.id,
        groupName: group.name,
        currency: group.currency,
        personId,
        personName: group.names.get(personId) ?? `Member ${personId}`,
        direction: (transfer.from === viewerId ? "you_owe" : "owes_you") as "you_owe" | "owes_you",
        amountCents: transfer.amountCents,
      };
    });
}

interface Exclusion {
  ref: string;
  groupId: number;
  kind: "payment" | "expense" | "adjustment";
  recordId: number;
  phrase: string;
  href: string;
  apply: (group: HypotheticalGroup) => void;
}

function expenseShareEffects(input: {
  amountCents: number;
  convertedCents: number;
  currency: string;
  shares: { userId: number; shareCents: number }[];
}): Map<number, number> {
  const effects = new Map<number, number>();
  const step = input.currency === "JPY" || input.currency === "KRW" ? 100 : 1;
  if (input.convertedCents === input.amountCents && step === 1) {
    for (const share of input.shares) effects.set(share.userId, share.shareCents);
    return effects;
  }
  const denominator = input.amountCents * step;
  const ranked = input.shares.map((share) => {
    const scaled = share.shareCents * input.convertedCents;
    return {
      userId: share.userId,
      floorUnits: Math.floor(scaled / denominator),
      remainder: scaled % denominator,
    };
  });
  const totalUnits = Math.floor(input.convertedCents / step);
  const assigned = ranked.reduce((sum, entry) => sum + entry.floorUnits, 0);
  const leftover = totalUnits - assigned;
  ranked.sort((left, right) => right.remainder - left.remainder || left.userId - right.userId);
  for (let index = 0; index < ranked.length; index++) {
    const extra = index < leftover ? 1 : 0;
    effects.set(ranked[index].userId, (ranked[index].floorUnits + extra) * step);
  }
  return effects;
}

async function loadExclusions(ctx: ToolContext, refs: string[]): Promise<Exclusion[]> {
  const exclusions: Exclusion[] = [];
  const timeZone = viewerTimeZone(ctx.timeZone);
  for (const ref of refs) {
    const parsed = parseRef(ref);
    if (!parsed || (parsed.kind !== "payment" && parsed.kind !== "expense" && parsed.kind !== "adjustment")) {
      throw new ToolInputError("Only an existing payment, expense or adjustment can be excluded.");
    }
    if (parsed.kind === "payment") {
      const rows = await sql`
        SELECT s.id, s.group_id, s.payer_id, s.recipient_id,
          COALESCE(s.converted_cents, s.amount_cents) AS cents,
          s.amount_cents, s.currency, to_char(s.settled_date, 'YYYY-MM-DD') AS date,
          p.display_name AS payer_name, r.display_name AS recipient_name
        FROM settlements s
        JOIN users p ON p.id = s.payer_id
        JOIN users r ON r.id = s.recipient_id
        WHERE s.id = ${parsed.id} AND s.group_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = s.group_id AND gm.user_id = ${ctx.viewerId})`;
      if (rows.length === 0) throw new ToolInputError("You can only exclude records you can read.");
      const row = rows[0];
      const payerId = Number(row.payer_id);
      const recipientId = Number(row.recipient_id);
      const payerName = String(row.payer_name ?? `Member ${payerId}`);
      const recipientName = String(row.recipient_name ?? `Member ${recipientId}`);
      const money = fmtMoney(Number(row.amount_cents ?? row.cents ?? 0), String(row.currency ?? "USD"));
      const date = row.date ? shortDate(String(row.date)) : "";
      const base = payerId === ctx.viewerId
        ? `your ${money} payment to ${recipientName}`
        : recipientId === ctx.viewerId
          ? `${payerName}'s ${money} payment`
          : `${payerName}'s ${money} payment to ${recipientName}`;
      const phrase = date ? `${base} on ${date}` : base;
      exclusions.push({
        ref,
        groupId: Number(row.group_id),
        kind: "payment",
        recordId: parsed.id,
        phrase,
        href: refHref("payment", parsed.id, Number(row.group_id)),
        apply: (group) => {
          const cents = Number(row.cents);
          group.nets.set(Number(row.payer_id), (group.nets.get(Number(row.payer_id)) ?? 0) - cents);
          group.nets.set(Number(row.recipient_id), (group.nets.get(Number(row.recipient_id)) ?? 0) + cents);
        },
      });
      continue;
    }
    if (parsed.kind === "expense") {
      const rows = await sql`
        SELECT e.id, e.group_id, e.payer_id, e.amount_cents, e.converted_cents, e.currency, e.unit_id,
          e.title, to_char(e.expense_date, 'YYYY-MM-DD') AS date, p.display_name AS payer_name
        FROM expenses e
        JOIN users p ON p.id = e.payer_id
        WHERE e.id = ${parsed.id}
          AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${ctx.viewerId})`;
      if (rows.length === 0) throw new ToolInputError("You can only exclude records you can read.");
      const row = rows[0];
      if (row.unit_id !== null && row.unit_id !== undefined) {
        throw new ToolInputError("An expense tracked in units cannot be excluded from a money balance.");
      }
      const shares = await sql`
        SELECT es.user_id, es.share_cents FROM expense_shares es WHERE es.expense_id = ${parsed.id}`;
      const effects = expenseShareEffects({
        amountCents: Number(row.amount_cents),
        convertedCents: Number(row.converted_cents),
        currency: String(row.currency),
        shares: shares.map((share) => ({ userId: Number(share.user_id), shareCents: Number(share.share_cents) })),
      });
      const payerName = String(row.payer_name ?? `Member ${Number(row.payer_id)}`);
      const money = fmtMoney(Number(row.amount_cents ?? 0), String(row.currency ?? "USD"));
      const title = String(row.title ?? "Expense");
      const date = row.date ? shortDate(String(row.date)) : "";
      const base = Number(row.payer_id) === ctx.viewerId
        ? `your ${money} expense "${title}"`
        : `${payerName}'s ${money} expense "${title}"`;
      exclusions.push({
        ref,
        groupId: Number(row.group_id),
        kind: "expense",
        recordId: parsed.id,
        phrase: date ? `${base} on ${date}` : base,
        href: refHref("expense", parsed.id, Number(row.group_id)),
        apply: (group) => {
          group.nets.set(Number(row.payer_id), (group.nets.get(Number(row.payer_id)) ?? 0) - Number(row.converted_cents));
          for (const [userId, cents] of effects) {
            group.nets.set(userId, (group.nets.get(userId) ?? 0) + cents);
          }
        },
      });
      continue;
    }
    const rows = await sql`
      SELECT go.id, go.group_id, go.title, go.amount_cents, g.currency,
        to_char(go.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS date,
        goa.user_id, goa.side, goa.share_cents
      FROM group_obligations go
      JOIN groups g ON g.id = go.group_id
      JOIN group_obligation_allocations goa ON goa.obligation_id = go.id
      WHERE go.id = ${parsed.id}
        AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${ctx.viewerId})`;
    if (rows.length === 0) throw new ToolInputError("You can only exclude records you can read.");
    const groupId = Number(rows[0].group_id);
    const money = fmtMoney(Number(rows[0].amount_cents ?? 0), String(rows[0].currency ?? "USD"));
    const localDate = viewerDate(rows[0].date, timeZone);
    const date = localDate ? shortDate(localDate) : "";
    const base = `the ${money} adjustment "${String(rows[0].title ?? "Adjustment")}"`;
    exclusions.push({
      ref,
      groupId,
      kind: "adjustment",
      recordId: parsed.id,
      phrase: date ? `${base} on ${date}` : base,
      href: refHref("adjustment", parsed.id, groupId),
      apply: (group) => {
        for (const row of rows) {
          const delta = row.side === "receives" ? -Number(row.share_cents) : Number(row.share_cents);
          group.nets.set(Number(row.user_id), (group.nets.get(Number(row.user_id)) ?? 0) + delta);
        }
      },
    });
  }
  return exclusions;
}

async function whatIf(ctx: ToolContext, args: z.infer<typeof whatIfSchema>): Promise<ToolOutcome> {
  const exclusions = await loadExclusions(ctx, args.exclude ?? []);
  const groupIds = [...new Set([
    ...(args.groupId ? [args.groupId] : []),
    ...exclusions.map((exclusion) => exclusion.groupId),
    ...(args.payments ?? []).map((payment) => payment.groupId ?? args.groupId ?? ctx.groupId),
    ...(args.expenses ?? []).map((expense) => expense.groupId ?? args.groupId ?? ctx.groupId),
  ])];
  if ((args.payments?.length ?? 0) + (args.expenses?.length ?? 0) + exclusions.length === 0) {
    throw new ToolInputError("Give at least one hypothetical payment or expense.");
  }
  const rows = await sql`
    SELECT g.id, g.name, g.currency, b.user_id, b.display_name, b.net_cents
    FROM groups g
    JOIN group_members me ON me.group_id = g.id AND me.user_id = ${ctx.viewerId}
    CROSS JOIN LATERAL group_balance_rows(g.id) b
    WHERE g.id = ANY(${groupIds}::bigint[])
    ORDER BY g.id, b.user_id`;
  const groups = new Map<number, HypotheticalGroup>();
  for (const row of rows) {
    const id = Number(row.id);
    const group = groups.get(id) ?? {
      id,
      name: String(row.name),
      currency: String(row.currency),
      nets: new Map<number, number>(),
      names: new Map<number, string>(),
    };
    const userId = Number(row.user_id);
    group.nets.set(userId, Number(row.net_cents));
    group.names.set(userId, String(row.display_name));
    groups.set(id, group);
  }
  if (groupIds.some((id) => !groups.has(id))) {
    throw new ToolInputError("You can only model hypotheticals in groups you can read.");
  }
  for (const [id, group] of groups) {
    if (!group.nets.has(ctx.viewerId)) throw new ToolInputError(`You are not a member of group ${id}.`);
  }
  const beforeByGroup = new Map<number, ReturnType<typeof viewerObligations>>();
  for (const group of groups.values()) beforeByGroup.set(group.id, viewerObligations(group, ctx.viewerId));
  const descriptions = new Map<number, string[]>();
  const describe = (groupId: number, text: string) => {
    const list = descriptions.get(groupId) ?? [];
    list.push(text);
    descriptions.set(groupId, list);
  };
  for (const exclusion of exclusions) {
    const group = groups.get(exclusion.groupId);
    if (!group) continue;
    exclusion.apply(group);
    describe(exclusion.groupId, `If ${exclusion.phrase} were left out in ${group.name}`);
  }
  for (const payment of args.payments ?? []) {
    const groupId = payment.groupId ?? args.groupId ?? ctx.groupId;
    const group = groups.get(groupId)!;
    if (!group.nets.has(payment.fromUserId) || !group.nets.has(payment.toUserId)) {
      throw new ToolInputError("Hypothetical payments must be between members of the group.");
    }
    group.nets.set(payment.fromUserId, (group.nets.get(payment.fromUserId) ?? 0) + payment.amountCents);
    group.nets.set(payment.toUserId, (group.nets.get(payment.toUserId) ?? 0) - payment.amountCents);
    const money = fmtMoney(payment.amountCents, group.currency);
    const fromName = group.names.get(payment.fromUserId) ?? `Member ${payment.fromUserId}`;
    const toName = group.names.get(payment.toUserId) ?? `Member ${payment.toUserId}`;
    describe(groupId, payment.fromUserId === ctx.viewerId
      ? `If you paid ${toName} ${money} in ${group.name}`
      : payment.toUserId === ctx.viewerId
        ? `If ${fromName} paid you ${money} in ${group.name}`
        : `If ${fromName} paid ${toName} ${money} in ${group.name}`);
  }
  for (const expense of args.expenses ?? []) {
    const groupId = expense.groupId ?? args.groupId ?? ctx.groupId;
    const group = groups.get(groupId)!;
    if (expense.currency !== group.currency) {
      throw new ToolInputError(`Hypothetical expenses in ${group.name} must use ${group.currency}.`);
    }
    if (!group.nets.has(expense.payerId)) {
      throw new ToolInputError("The hypothetical payer is not in the group.");
    }
    for (const participant of expense.participants) {
      if (!group.nets.has(participant.userId)) {
        throw new ToolInputError("A hypothetical participant is not in the group.");
      }
    }
    const shares = computeDraftShares({
      title: expense.title,
      amountCents: expense.amountCents,
      currency: expense.currency,
      date: expense.date,
      payerId: expense.payerId,
      categoryId: expense.categoryId ?? null,
      notes: expense.notes ?? "",
      splitMethod: expense.splitMethod,
      participants: expense.participants,
      items: expense.items,
      itemizedTaxCents: expense.itemizedTaxCents,
      itemizedTipCents: expense.itemizedTipCents,
    });
    for (const [userId, shareCents] of shares.entries()) {
      group.nets.set(userId, (group.nets.get(userId) ?? 0) - shareCents);
    }
    group.nets.set(expense.payerId, (group.nets.get(expense.payerId) ?? 0) + expense.amountCents);
    const payerName = group.names.get(expense.payerId) ?? `Member ${expense.payerId}`;
    describe(groupId, `If ${payerName} paid "${expense.title}" in ${group.name}`);
  }
  const afterByGroup = new Map<number, ReturnType<typeof viewerObligations>>();
  for (const group of groups.values()) afterByGroup.set(group.id, viewerObligations(group, ctx.viewerId));
  const before = [...beforeByGroup.values()].flat();
  const after = [...afterByGroup.values()].flat();
  const subjects: EvidenceSubject[] = [];
  for (const entry of before) {
    subjects.push(balanceSubject({
      person: subjectPerson(ctx, entry.personId, entry.personName),
      scope: "group",
      group: { id: entry.groupId, name: entry.groupName },
      currency: entry.currency,
      direction: entry.direction,
      amountCents: entry.amountCents,
    }));
  }
  for (const entry of after) {
    subjects.push(balanceSubject({
      person: subjectPerson(ctx, entry.personId, entry.personName),
      scope: "group",
      group: { id: entry.groupId, name: entry.groupName },
      currency: entry.currency,
      direction: entry.direction,
      amountCents: entry.amountCents,
      hypothetical: true,
    }));
  }
  for (const payment of args.payments ?? []) {
    const groupId = payment.groupId ?? args.groupId ?? ctx.groupId;
    const group = groups.get(groupId);
    if (!group) continue;
    subjects.push(aggregateSubject({
      measure: "what_if",
      payer: null,
      scope: "group",
      group: { id: group.id, name: group.name },
      currency: group.currency,
      amountCents: payment.amountCents,
      count: 0,
    }));
  }
  for (const expense of args.expenses ?? []) {
    const groupId = expense.groupId ?? args.groupId ?? ctx.groupId;
    const group = groups.get(groupId);
    if (!group) continue;
    subjects.push(aggregateSubject({
      measure: "what_if",
      payer: null,
      scope: "group",
      group: { id: group.id, name: group.name },
      currency: expense.currency,
      amountCents: expense.amountCents,
      count: 0,
    }));
  }
  const refs = [
    ...[...groups.values()].map((group) => refInfo("group", group.id, group.name, group.id)),
    ...[...new Map([...before, ...after].map((entry) => [entry.personId, entry])).values()]
      .map((entry) => refInfo("person", entry.personId, entry.personName, null)),
    ...exclusions.map((exclusion) => refInfo(
      exclusion.kind,
      exclusion.recordId,
      exclusion.phrase,
      exclusion.groupId,
      undefined,
      groups.get(exclusion.groupId)?.name ?? null
    )),
  ];
  return {
    ok: true,
    result: {
      ok: true,
      hypothetical: true,
      before,
      after,
      groups: [...groups.values()].map((group) => ({
        groupId: group.id,
        groupName: group.name,
        currency: group.currency,
        before: beforeByGroup.get(group.id) ?? [],
        after: afterByGroup.get(group.id) ?? [],
      })),
      refs,
    },
    refs,
    rowCount: before.length + after.length,
    error: null,
    subjects,
  };
}

const DRAFT_STOPWORDS = new Set([
  "the", "a", "an", "for", "with", "and", "of", "to", "at", "on", "in", "my", "our",
  "expense", "purchase", "payment", "bill", "cost",
]);

function meaningfulWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1 && !DRAFT_STOPWORDS.has(word) && !/^\d+$/.test(word));
}

function userSupportsTitle(text: string, title: string): boolean {
  const words = meaningfulWords(title);
  if (words.length === 0) return false;
  const haystack = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return words.some((word) => haystack.includes(` ${word} `));
}

function memberIdentityStrings(ctx: ToolContext, userId: number): string[] {
  const raw = [ctx.memberNames.get(userId), ctx.memberUsernames?.get(userId)]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  const parts = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim().toLowerCase();
    parts.add(trimmed);
    for (const token of trimmed.split(/[^a-z0-9]+/i).filter((word) => word.length >= 2)) {
      parts.add(token);
    }
  }
  return [...parts];
}

function memberMentionedInText(ctx: ToolContext, text: string, userId: number): string[] {
  const identities = memberIdentityStrings(ctx, userId);
  if (identities.length === 0) return [];
  const matched: string[] = [];
  for (const ident of identities) {
    const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${escaped}\\b`, "i").test(text)) matched.push(ident);
  }
  if (matched.length > 0) return matched;
  const words = [...new Set((text.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []))];
  for (const word of words) {
    const matchesThis = identities.some((ident) => ident.includes(word));
    if (!matchesThis) continue;
    let matchesOther = false;
    for (const otherId of ctx.memberIds) {
      if (otherId === userId) continue;
      if (memberIdentityStrings(ctx, otherId).some((ident) => ident.includes(word))) {
        matchesOther = true;
        break;
      }
    }
    if (!matchesOther) matched.push(word);
  }
  return matched;
}

function userSupportsPayer(ctx: ToolContext, text: string, payerId: number): boolean {
  if (payerId === ctx.viewerId) {
    return /\b(?:i|i'll|i’d|i'd|me|my)\b[^.]{0,24}\b(?:paid|pay|fronted|covered|spent|paying|will pay)\b|\b(?:paid|pay|fronted|covered)\b[^.]{0,16}\b(?:by me|myself|i did)\b|\b(?:i'?ll|i will|i'?d)\s+(?:cover|get|take care of)\s+(?:it|this|that)\b|\bit'?s\s+on\s+me\b|\b(?:put|charge)\s+it\s+on\s+me\b|\bmy\s+treat\b|\bi'?ve\s+got\s+(?:it|this)\b/i.test(text);
  }
  const tokens = memberMentionedInText(ctx, text, payerId);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(`(?:\\b${escaped}\\b\\s+(?:paid|pays|pay|paying|covered|covers|fronted|fronts|spent|spends|picked\\s+up|got\\s+(?:the\\s+)?(?:bill|tab|check))|(?:paid|covered|fronted|spent)\\s+by\\s+\\b${escaped}\\b|\\bon\\s+${escaped}\\b)`, "i").test(text)
    ) {
      return true;
    }
  }
  const current = (ctx.currentMessage ?? "").trim();
  if (current && current.split(/\s+/).length <= 3) {
    const currentTokens = memberMentionedInText(ctx, current, payerId);
    if (currentTokens.length > 0) return true;
  }
  return false;
}

function userSupportsParticipants(ctx: ToolContext, text: string, ids: number[]): boolean {
  const unique = [...new Set(ids)];
  const allMembers = [...ctx.memberIds].sort((left, right) => left - right);
  const sorted = [...unique].sort((left, right) => left - right);
  if (allMembers.length === sorted.length && allMembers.every((id, index) => id === sorted[index])) {
    if (/\b(?:everyone|everybody|all of us|all of them|whole group|the group|us all)\b/i.test(text)) return true;
  }
  const words: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  if (unique.includes(ctx.viewerId) && unique.length === 2 &&
    /\b(?:between|with)\s+(?:the\s+two\s+of\s+us|us\s+two|you\s+and\s+me)\b/i.test(text)) return true;
  const countMatch = /\b(?:for\s+)?(?:the\s+)?(all\s+)?(two|three|four|five|six|seven|eight|nine|ten|\d+)\s+of\s+us\b/i.exec(text);
  if (countMatch) {
    const count = /^\d+$/.test(countMatch[2]) ? Number(countMatch[2]) : words[countMatch[2].toLowerCase()];
    if (count === unique.length && sorted.length === allMembers.length && sorted.every((id, index) => id === allMembers[index])) return true;
  }
  const others = unique.filter((id) => id !== ctx.viewerId);
  if (others.length === 0) return /\b(?:just me|only me|myself|for me)\b/i.test(text);
  return others.every((id) => memberMentionedInText(ctx, text, id).length > 0);
}

function draftInheritIntent(text: string, title: string): boolean {
  if (!text.trim()) return false;
  if (/\b(?:add|log|record|enter|create|save)\s+(?:a|an|another|new)\b/i.test(text)) return false;
  if (/\banother\b|\bnew\s+(?:expense|purchase|payment|record|item|one)\b/i.test(text)) return false;
  if (userSupportsTitle(text, title)) return true;
  return /\b(?:it|the\s+draft|this|this\s+one)\b/i.test(text);
}

async function proposeDraft(ctx: ToolContext, args: z.infer<typeof draftSchema>): Promise<ToolOutcome> {
  const aborted = (): ToolOutcome => ({
    ok: false,
    result: { ok: false, error: "The turn timed out, so nothing was recorded and no preview was created." },
    refs: [],
    rowCount: 0,
    error: "The turn timed out, so nothing was recorded and no preview was created.",
    subjects: [],
  });
  if (ctx.signal?.aborted) return aborted();
  const { sources, ...draftArgs } = args;
  let normalized;
  try {
    normalized = parseDraftInput(draftArgs, ctx.memberIds, ctx.categoryIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The draft was not valid.";
    return { ok: false, result: { ok: false, error: message }, refs: [], rowCount: 0, error: message, subjects: [] };
  }
  const confirmed = await sql`
    SELECT d.confirmed_expense_id AS expense_id, e.title, e.amount_cents, e.currency,
      to_char(e.expense_date, 'YYYY-MM-DD') AS date, e.payer_id
    FROM ai_chat_drafts d
    JOIN expenses e ON e.id = d.confirmed_expense_id
    WHERE d.conversation_id = ${ctx.conversationId} AND d.user_id = ${ctx.viewerId}
      AND d.state = 'confirmed' AND d.confirmed_expense_id IS NOT NULL
      AND e.amount_cents = ${normalized.amountCents}
      AND e.expense_date = ${normalized.date}::date
      AND e.payer_id = ${normalized.payerId}
    ORDER BY e.id DESC`;
  const duplicate = confirmed.find((row) => Number(row.expense_id) !== (args.separateFrom ?? null));
  if (duplicate) {
    const message = `"${duplicate.title}" for ${fmtMoney(Number(duplicate.amount_cents), String(duplicate.currency))} on ${duplicate.date} was already recorded from this chat (expense:${duplicate.expense_id}). If this is a different expense, include separateFrom: ${duplicate.expense_id} in the proposal.`;
    return { ok: false, result: { ok: false, error: message }, refs: [], rowCount: 0, error: message, subjects: [] };
  }
  const active = await loadActiveDraft(ctx.conversationId, ctx.viewerId, ctx.groupId);
  if (ctx.signal?.aborted) return aborted();
  let userText = ctx.userText;
  if (userText === undefined) {
    const history = await runQuery<{ body: string }>(
      "SELECT m.body FROM ai_chat_messages m JOIN ai_chat_conversations c ON c.id = m.conversation_id WHERE m.conversation_id = $1 AND c.user_id = $2 AND m.role = 'user' ORDER BY m.id DESC LIMIT 6",
      [ctx.conversationId, ctx.viewerId]
    );
    userText = history.map((entry) => String(entry.body ?? "")).join("\n");
  }
  const receiptNotesAvailable = (ctx.receiptNotes?.length ?? 0) > 0;
  let receiptAvailableCache: boolean | null = receiptNotesAvailable ? true : null;
  const checkReceiptAvailable = async (): Promise<boolean> => {
    if (receiptAvailableCache !== null) return receiptAvailableCache;
    const marker = await runQuery<{ has_message_receipt: boolean; has_draft_receipt: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM ai_chat_attachments a
        JOIN ai_chat_messages m ON m.id = a.message_id
        WHERE a.conversation_id = $1 AND a.user_id = $2 AND m.role = 'user'
          AND m.id > COALESCE((
            SELECT max(ev.id) FROM ai_chat_messages ev
            WHERE ev.conversation_id = $1
              AND ev.app_event->>'type' = 'expense_confirmed'
          ), 0)
          AND m.id >= COALESCE((
            SELECT min(recent.id) FROM (
              SELECT id FROM ai_chat_messages
              WHERE conversation_id = $1 AND role = 'user'
              ORDER BY id DESC LIMIT 10
            ) recent
          ), 0)
      ) AS has_message_receipt,
      EXISTS (
        SELECT 1 FROM ai_chat_drafts d
        WHERE d.id = $3::bigint AND d.conversation_id = $1 AND d.user_id = $2 AND d.receipt_message_id IS NOT NULL
      ) AS has_draft_receipt`,
      [ctx.conversationId, ctx.viewerId, active?.id ?? null]
    );
    receiptAvailableCache = marker[0]?.has_message_receipt === true || marker[0]?.has_draft_receipt === true;
    return receiptAvailableCache;
  };
  const participantIds = draftArgs.participants.map((entry) => entry.userId);
  const activeFields = active?.fields ?? null;
  const activeParticipants = activeFields
    ? activeFields.participants.map((entry) => entry.userId).sort((left, right) => left - right)
    : [];
  const canInheritDraft = Boolean(activeFields) && draftInheritIntent(ctx.currentMessage ?? "", activeFields?.title ?? "");
  const supports = {
    title: async (source: "user" | "receipt" | "draft"): Promise<boolean> =>
      source === "receipt"
        ? await checkReceiptAvailable()
        : source === "draft"
          ? Boolean(canInheritDraft && activeFields && (
            activeFields.title.toLowerCase() === draftArgs.title.toLowerCase() ||
            userSupportsTitle(userText ?? "", draftArgs.title)
          ))
          : userSupportsTitle(userText ?? "", draftArgs.title),
    payer: async (source: "user" | "receipt" | "draft"): Promise<boolean> =>
      source === "receipt"
        ? await checkReceiptAvailable()
        : source === "draft"
          ? Boolean(canInheritDraft && activeFields && (
            activeFields.payerId === draftArgs.payerId ||
            userSupportsPayer(ctx, userText ?? "", draftArgs.payerId)
          ))
          : userSupportsPayer(ctx, userText ?? "", draftArgs.payerId),
    participants: async (source: "user" | "receipt" | "draft"): Promise<boolean> =>
      source === "receipt"
        ? await checkReceiptAvailable()
        : source === "draft"
          ? Boolean(canInheritDraft && activeFields && participantIds
            .filter((id) => !activeParticipants.includes(id))
            .every((id) => userSupportsParticipants(ctx, userText ?? "", [id])))
          : userSupportsParticipants(ctx, userText ?? "", participantIds),
  };
  const missing: string[] = [];
  for (const key of ["title", "payer", "participants"] as const) {
    const declared = sources?.[key];
    let supported = declared ? await supports[key](declared) : false;
    if (!supported && declared === undefined) {
      if (await supports[key]("user")) supported = true;
      else if (await supports[key]("receipt")) supported = true;
      else if (await supports[key]("draft")) supported = true;
    }
    if (!supported) missing.push(key);
  }
  if (missing.length > 0) {
    const labels = missing.map((key) =>
      key === "title" ? "what the expense was for" : key === "payer" ? "who paid" : "who should split it"
    );
    throw new ToolInputError(`Ask the user one specific question before creating a draft: ${labels.join(", ")}. Do not assume a payer or participants.`);
  }
  const dependencies: SourceRef[] = [{ ref: `group:${ctx.groupId}`, groupId: ctx.groupId }];
  const dependencyKeys = new Set(dependencies.map(sourceRefKey));
  for (const source of ctx.getTurnSourceRefs?.() ?? []) {
    const key = sourceRefKey(source);
    if (dependencyKeys.has(key)) continue;
    dependencies.push(source);
    dependencyKeys.add(key);
  }
  const sourceRefs = await resolveStoredSourceRefs(dependencies, ctx.viewerId, sourceRefsAccessible);
  if (sourceRefs === null) {
    const message = "Some referenced records are no longer accessible, so the draft was not saved.";
    return { ok: false, result: { ok: false, error: message }, refs: [], rowCount: 0, error: message, subjects: [] };
  }
  const preview = buildDraftPreview(normalized);
  if (ctx.signal?.aborted) return aborted();
  const draftId = await saveActiveDraft({
    conversationId: ctx.conversationId,
    groupId: ctx.groupId,
    userId: ctx.viewerId,
    draft: normalized,
    sourceRefs,
    attemptToken: ctx.attemptToken ?? null,
  });
  if (ctx.signal?.aborted) {
    await cancelDraftById(draftId, ctx.conversationId, ctx.viewerId);
    return aborted();
  }
  return {
    ok: true,
    result: {
      ok: true,
      replacedDraftId: active?.id ?? null,
      draftId,
      fields: normalized,
      preview: {
        totalCents: preview.totalCents,
        currency: preview.currency,
        computedShares: preview.computedShares.map((share) => ({
          userId: share.userId,
          displayName: ctx.memberNames.get(share.userId) ?? `Member ${share.userId}`,
          shareCents: share.shareCents,
        })),
        roundingSummary: preview.roundingSummary,
      },
    },
    refs: [],
    rowCount: 1,
    error: null,
    subjects: [],
  };
}

async function composeAnswer(ctx: ToolContext, args: z.infer<typeof composeAnswerSchema>): Promise<ToolOutcome> {
  const available = await hydrateSelectedSubjects(ctx, dedupeSubjects(ctx.readSubjects ?? []));
  const duplicates = duplicateRecordKeys(available);
  const chosen: EvidenceSubject[] = [];
  const facts: { subjectId: string; text: string }[] = [];
  for (const item of args.facts) {
    const subject = available.find((entry) =>
      entry.id.toLowerCase() === item.subject.toLowerCase() ||
      (entry.kind === "record" && `${entry.recordKind}:${entry.recordId}` === item.subject.toLowerCase())
    );
    if (!subject) throw new ToolInputError("That fact was not read in this turn.");
    let text: string;
    try {
      const selection: FactSelection = {
        ...item,
        aspect: item.aspect as FactAspect,
        ...(item.aspect === "share" && item.personId === undefined ? { personId: ctx.viewerId } : {}),
        ...(item.aspect === "balance" && subject.kind === "balance" ? {
          personId: item.personId ?? subject.person.id,
          direction: item.direction ?? subject.direction,
          hypothetical: item.hypothetical ?? subject.hypothetical === true,
        } : {}),
      };
      text = renderFactAspect(subject, selection, ctx.viewerId);
      if (subject.kind === "record" && duplicates.has(recordDuplicateKey(subject))) {
        text = text.endsWith(".")
          ? `${text.slice(0, -1)} (record ${subject.recordId}).`
          : `${text} (record ${subject.recordId})`;
      }
    } catch (error) {
      throw new ToolInputError(error instanceof Error ? error.message : "That fact cannot support that statement.");
    }
    if (!chosen.some((entry) => subjectKey(entry) === subjectKey(subject))) chosen.push(subject);
    facts.push({ subjectId: subject.id, text });
  }
  const hasBalance = chosen.some((subject) => subject.kind === "balance");
  const note = sanitizeAnswerNote(args.note ?? "", hasBalance);
  const subjectIds = chosen.map((subject) => subject.id);
  ctx.composedAnswer = { note, facts, hiddenCount: 0, subjectIds };
  return {
    ok: true,
    result: { ok: true, note, facts: facts.map((fact) => fact.text), hiddenCount: 0 },
    refs: [],
    rowCount: facts.length,
    error: null,
    subjects: chosen,
  };
}

export async function executeTool(ctx: ToolContext, name: string, rawArgs: string): Promise<ToolOutcome> {
  try {
    const args = validateToolArgs(name, rawArgs);
    let outcome: ToolOutcome;
    if (name === "search_records") outcome = await searchRecords(ctx, args as z.infer<typeof searchSchema>);
    else if (name === "summarize_records") outcome = await summarizeRecords(ctx, args as z.infer<typeof summarizeSchema>);
    else if (name === "get_record") outcome = await getRecord(ctx, args as z.infer<typeof recordSchema>);
    else if (name === "get_balances") outcome = await getBalances(ctx);
    else if (name === "explain_ledger") outcome = await explainLedger(ctx, args as z.infer<typeof ledgerSchema>);
    else if (name === "what_if") outcome = await whatIf(ctx, args as z.infer<typeof whatIfSchema>);
    else if (name === "propose_expense_draft") outcome = await proposeDraft(ctx, args as z.infer<typeof draftSchema>);
    else if (name === "compose_answer") outcome = await composeAnswer(ctx, args as z.infer<typeof composeAnswerSchema>);
    else return { ok: false, result: { ok: false, error: `Unknown tool: ${name}` }, refs: [], rowCount: 0, error: `Unknown tool: ${name}`, subjects: [] };
    if (name !== "compose_answer" && outcome.ok && outcome.subjects && outcome.subjects.length > 0) {
      ctx.readSubjects = dedupeSubjects([...(ctx.readSubjects ?? []), ...outcome.subjects]);
    }
    if (outcome.ok && outcome.subjects && outcome.subjects.length > 0 && outcome.result && typeof outcome.result === "object" && !Array.isArray(outcome.result)) {
      return {
        ...outcome,
        result: {
          ...(outcome.result as Record<string, unknown>),
          evidenceSubjects: outcome.subjects.map((subject) => subject.id).join(" "),
        },
      };
    }
    return outcome;
  } catch (error) {
    if (error instanceof ToolInputError) {
      return { ok: false, result: { ok: false, error: error.message }, refs: [], rowCount: 0, error: error.message, subjects: [] };
    }
    if (error instanceof DomainError) {
      return { ok: false, result: { ok: false, error: error.message }, refs: [], rowCount: 0, error: error.message, subjects: [] };
    }
    console.error("AI tool failed:", error instanceof Error ? error.stack ?? error.message : String(error));
    const message = "The lookup failed.";
    return { ok: false, result: { ok: false, error: message }, refs: [], rowCount: 0, error: message, subjects: [] };
  }
}

export function collectOutcomeRefs(outcome: ToolOutcome): RefInfo[] {
  const refs = new Map<string, RefInfo>();
  const add = (ref: RefInfo) => {
    const key = `${ref.ref}:${ref.groupId ?? "null"}`;
    if (!refs.has(key)) refs.set(key, ref);
  };
  for (const ref of outcome.refs) add(ref);
  for (const ref of collectRefs(outcome.result)) add(ref);
  return [...refs.values()];
}

export function collectOutcomeSourceRefs(outcome: ToolOutcome): SourceRef[] {
  const refs = new Map<string, SourceRef>();
  const add = (source: SourceRef) => refs.set(`${source.ref}:${source.groupId ?? "null"}`, source);
  for (const ref of outcome.refs) {
    add({ ref: ref.ref, groupId: ref.groupId, ...(ref.groupName ? { groupName: ref.groupName } : {}) });
  }
  for (const ref of collectRefs(outcome.result)) {
    add({ ref: ref.ref, groupId: ref.groupId, ...(ref.groupName ? { groupName: ref.groupName } : {}) });
  }
  for (const source of scanSourceRefs(outcome.result)) {
    add(source);
  }
  return [...refs.values()];
}
