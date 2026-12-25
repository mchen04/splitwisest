import { z } from "zod";
import type { NeonQueryFunctionInTransaction } from "@neondatabase/serverless";
import { sql } from "./db";
import { computeShares, computeItemizedShares, fmtMoney, SplitMethod } from "./money";
import { convert, CURRENCIES } from "./fx";
import { currencyStep, validateCurrencyAmount } from "./currencies";
import { ApiError, badRequest, forbidden, notFound } from "./api";
import { loadGroupMemberIds } from "./balances";
import { requireGroupUnit } from "./group-units";
import { formatDenomination } from "./units";
import { activityData } from "./activity";
import { Change, diffExpense, ExpenseSnapshot } from "./activity-diff";
import { VersionToken, versionToken } from "./versions";
import { AuthError, markSessionOwner } from "./auth";
import { convertExpenseShares } from "./ai-debt-explanation";

export const ExpenseBody = z.object({
  title: z.string().trim().min(1, "Title is required").max(120),
  amountCents: z.number().int().positive("Amount must be positive").max(100_000_000_000),
  currency: z.string().refine((c) => CURRENCIES.includes(c), "Unsupported currency"),
  unitId: z.number().int().positive().nullable().optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  payerId: z.number().int().positive(),
  categoryId: z.number().int().positive().nullable().optional(),
  notes: z.string().max(2000).default(""),
  splitMethod: z.enum(["equal", "exact", "percentage", "shares", "itemized"]),
  participants: z
    .array(z.object({ userId: z.number().int().positive(), value: z.number().min(0, "Values must be positive").optional() }))
    .min(1, "At least one participant is required"),
  items: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        amountCents: z.number().int().min(0),
        participantIds: z.array(z.number().int().positive()).min(1),
      })
    )
    .optional(),
  itemizedTaxCents: z.number().int().min(0).optional(),
  itemizedTipCents: z.number().int().min(0).optional(),
  expectedUpdatedAt: VersionToken.optional(),
});

export type ExpenseInput = z.infer<typeof ExpenseBody>;

async function groupCurrencyFor(groupId: number): Promise<string> {
  const rows = await sql`SELECT currency FROM groups WHERE id = ${groupId}`;
  if (rows.length === 0) notFound();
  return rows[0].currency as string;
}

export type ExpenseActorsInput = {
  payerId: number;
  categoryId?: number | null;
  participants?: { userId: number }[];
  participantIds?: number[];
};

export function assertExpenseActors(
  memberIds: Set<number>,
  input: ExpenseActorsInput,
  categoryAllowed = false
): Set<number> {
  if (!memberIds.has(input.payerId)) badRequest("Payer must be a group member");
  const participantIds = input.participants?.map((p) => p.userId) ?? input.participantIds ?? [];
  for (const userId of participantIds) {
    if (!memberIds.has(userId)) badRequest("All participants must be group members");
  }
  const uniq = new Set(participantIds);
  if (uniq.size !== participantIds.length) badRequest("Duplicate participants");
  if (input.categoryId && !categoryAllowed) badRequest("Unknown category");
  return memberIds;
}

export async function validateExpenseActors(
  groupId: number,
  userId: number,
  input: ExpenseActorsInput
): Promise<Set<number>> {
  if (!input.categoryId) {
    return assertExpenseActors(await loadGroupMemberIds(groupId), input);
  }
  const members = await sql`
    SELECT gm.user_id, EXISTS (
      SELECT 1 FROM categories
      WHERE id = ${input.categoryId} AND (owner_id IS NULL OR owner_id = ${userId})
    ) AS category_allowed
    FROM group_members gm WHERE gm.group_id = ${groupId}`;
  return assertExpenseActors(
    new Set(members.map((member) => Number(member.user_id))),
    input,
    Boolean(members[0]?.category_allowed)
  );
}

export function validateExpenseShares(memberIds: Set<number>, input: ExpenseInput) {
  const unit = input.unitId != null;
  if (!unit) validateCurrencyAmount(input.amountCents, input.currency);
  let shares: Map<number, number>;
  if (input.splitMethod === "itemized") {
    if (!input.items || input.items.length === 0) badRequest("Itemized expenses need at least one item");
    // Item participants must be both group members AND part of the expense's
    // declared participant set, so a crafted payload can't saddle a member with a
    // share via items without listing them as a participant (the form derives the
    // participant set from the items, so legitimate submissions always satisfy this).
    const declared = new Set(input.participants.map((p) => p.userId));
    for (const item of input.items!) {
      if (new Set(item.participantIds).size !== item.participantIds.length) {
        badRequest("Duplicate item participants");
      }
      for (const pid of item.participantIds) {
        if (!memberIds.has(pid)) badRequest("All item participants must be group members");
        if (!declared.has(pid)) badRequest("Item participants must be expense participants");
      }
    }
    // Zero-decimal currencies (JPY/KRW) split items in whole units so an itemized
    // bill never produces an unpayable sub-yen/sub-won share.
    shares = computeItemizedShares(
      input.amountCents,
      input.items!,
      { taxCents: input.itemizedTaxCents, tipCents: input.itemizedTipCents },
      unit ? 1 : currencyStep(input.currency)
    );
  } else {
    // Zero-decimal currencies (JPY/KRW) have no sub-unit: snap the amount to a
    // whole unit and split in whole units so no unsettleable sub-yen/sub-won
    // share is produced. Mutating input.amountCents here keeps the stored amount,
    // the FX conversion, and the share sum consistent (the same input object is
    // used for storage and convert()). step === 1 leaves 2-decimal flows untouched.
    const step = unit ? 1 : currencyStep(input.currency);
    shares = computeShares(input.splitMethod as SplitMethod, input.amountCents, input.participants, step);
  }
  return shares;
}

function sharesJson(shares: Map<number, number>, input: ExpenseInput): string {
  const rawByUser = new Map(input.participants.map((p) => [p.userId, p.value ?? null]));
  return JSON.stringify(
    [...shares.entries()].map(([userId, cents]) => ({
      user_id: userId,
      share_cents: cents,
      raw_input: rawByUser.get(userId) ?? null,
    }))
  );
}

function itemsJson(input: ExpenseInput): string {
  if (input.splitMethod !== "itemized" || !input.items) return "[]";
  return JSON.stringify(
    input.items.map((i) => ({
      name: i.name.trim() || "Item",
      amount_cents: i.amountCents,
      participant_ids: i.participantIds,
    }))
  );
}

function itemizedTaxCents(input: ExpenseInput): number {
  return input.splitMethod === "itemized" ? input.itemizedTaxCents ?? 0 : 0;
}

function itemizedTipCents(input: ExpenseInput): number {
  return input.splitMethod === "itemized" ? input.itemizedTipCents ?? 0 : 0;
}

function memberIdsJson(userIds: number[]): string {
  return JSON.stringify(userIds.map((userId) => ({ user_id: userId })));
}

// Insert the expense, its shares, and its items in one transaction. The first
// statement takes the group lock; the second statement reads membership from a
// fresh snapshot after any lock wait.
export async function insertExpense(
  groupId: number,
  groupCurrency: string,
  createdBy: number,
  input: ExpenseInput,
  opts: {
    recurring?: {
      id: number;
      currentDate: string;
      nextDate: string;
      cadence: string;
      storedAnchorDay: number | null;
      effectiveAnchorDay: number;
    } | null;
    activity?: { actorName: string; type: string; actionText: string } | null;
  } = {}
): Promise<number | null> {
  const recurringId = opts.recurring?.id ?? null;
  const unit = input.unitId != null ? await requireGroupUnit(groupId, input.unitId) : null;
  const effectiveInput = unit ? { ...input, currency: groupCurrency } : input;
  const shares = recurringId === null
    ? validateExpenseShares(await validateExpenseActors(groupId, createdBy, effectiveInput), effectiveInput)
    : validateExpenseShares(await loadGroupMemberIds(groupId), effectiveInput);
  const { cents: convertedCents, rate } = unit
    ? { cents: input.amountCents, rate: 1 }
    : await convert(input.amountCents, input.currency, groupCurrency);
  const summary = opts.activity ? `${opts.activity.actorName} ${opts.activity.actionText}` : null;
  const data = opts.activity ? activityData({}, opts.activity.actionText) : "{}";
  const recurringCurrentDate = opts.recurring?.currentDate ?? null;
  const recurringNextDate = opts.recurring?.nextDate ?? null;
  const recurringCadence = opts.recurring?.cadence ?? null;
  const recurringStoredAnchorDay = opts.recurring?.storedAnchorDay ?? null;
  const recurringEffectiveAnchorDay = opts.recurring?.effectiveAnchorDay ?? null;
  const activityType = opts.activity?.type ?? null;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH share_rows AS (
      SELECT x.user_id, x.share_cents, x.raw_input
      FROM jsonb_to_recordset(${sharesJson(shares, effectiveInput)}::jsonb)
        AS x(user_id bigint, share_cents bigint, raw_input numeric)
    ),
    members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${effectiveInput.payerId}
      )
      AND (
        ${recurringId}::bigint IS NOT NULL OR ${activityType}::text IS NULL OR EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${createdBy}
        )
      )
      AND (
        ${recurringId}::bigint IS NULL OR ${effectiveInput.categoryId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM categories
          WHERE id = ${effectiveInput.categoryId ?? null}
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM share_rows sr
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = sr.user_id
        )
      )
    ),
    claimed_recurring AS (
      UPDATE recurring_expenses SET next_date = ${recurringNextDate}, anchor_day = ${recurringEffectiveAnchorDay},
        updated_at = now()
      FROM members_ok
      WHERE id = ${recurringId}
        AND next_date = ${recurringCurrentDate}
        AND active
        AND title = ${effectiveInput.title}
        AND amount_cents = ${effectiveInput.amountCents}
        AND currency = ${effectiveInput.currency}
        AND unit_id IS NOT DISTINCT FROM ${effectiveInput.unitId ?? null}
        AND payer_id = ${effectiveInput.payerId}
        AND category_id IS NOT DISTINCT FROM ${effectiveInput.categoryId ?? null}
        AND notes = ${effectiveInput.notes}
        AND cadence = ${recurringCadence}
        AND anchor_day IS NOT DISTINCT FROM ${recurringStoredAnchorDay}
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(participant_ids) AS p(user_id)
          FULL JOIN (SELECT user_id FROM share_rows) sr USING (user_id)
          WHERE p.user_id IS NULL OR sr.user_id IS NULL
        )
      RETURNING id
    ),
    insert_gate AS (
      SELECT NULL::bigint AS recurring_id FROM members_ok WHERE ${recurringId}::bigint IS NULL
      UNION ALL
      SELECT id FROM claimed_recurring
    ),
    e AS (
      INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate,
        expense_date, payer_id, category_id, notes, split_method, itemized_tax_cents,
        itemized_tip_cents, recurring_id, unit_id, created_by)
      SELECT ${groupId}, ${effectiveInput.title}, ${effectiveInput.amountCents}, ${effectiveInput.currency}, ${convertedCents},
        ${rate}, ${effectiveInput.date}, ${effectiveInput.payerId}, ${effectiveInput.categoryId ?? null}, ${effectiveInput.notes},
        ${effectiveInput.splitMethod}, ${itemizedTaxCents(effectiveInput)}, ${itemizedTipCents(effectiveInput)},
        insert_gate.recurring_id, ${effectiveInput.unitId ?? null}, ${createdBy}
      FROM insert_gate
      RETURNING id
    ),
    s AS (
      INSERT INTO expense_shares (expense_id, user_id, share_cents, raw_input)
      SELECT e.id, x.user_id, x.share_cents, x.raw_input
      FROM e, share_rows x
      RETURNING 1
    ),
    it AS (
      INSERT INTO expense_items (expense_id, name, amount_cents, participant_ids)
      SELECT e.id, x.name, x.amount_cents,
        ARRAY(SELECT jsonb_array_elements_text(x.participant_ids)::bigint)
      FROM e, jsonb_to_recordset(${itemsJson(effectiveInput)}::jsonb)
        AS x(name text, amount_cents bigint, participant_ids jsonb)
      RETURNING 1
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${createdBy}, ${activityType}, ${summary},
        jsonb_set(${data}::jsonb, '{expenseId}', to_jsonb(e.id))
      FROM e
      WHERE ${activityType}::text IS NOT NULL
      RETURNING 1
    )
    SELECT e.id FROM e`,
  ]);
  return rows[0] ? Number(rows[0].id) : null;
}

export async function createExpenseWithActivity(
  groupId: number,
  groupCurrency: string,
  createdBy: { id: number; displayName: string },
  input: ExpenseInput
): Promise<number> {
  const unit = input.unitId != null ? await requireGroupUnit(groupId, input.unitId) : null;
  const amountText = formatDenomination(input.amountCents, unit
    ? { kind: "unit", unitId: unit.id, name: unit.name }
    : { kind: "money", currency: input.currency });
  const actionText = `added "${input.title}" (${amountText})`;
  const id = await insertExpense(groupId, groupCurrency, createdBy.id, input, {
    activity: { actorName: createdBy.displayName, type: "expense.added", actionText },
  });
  if (id === null) badRequest("Payer and participants must be group members");
  return id;
}

export async function createExpenseForViewer(
  token: string,
  rawGroupId: string,
  input: ExpenseInput | null,
  invalid?: unknown
): Promise<{ id: number; expense: Record<string, unknown> }> {
  const parsedGroupId = Number(rawGroupId);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const categoryId = input?.categoryId ?? null;
  const unitId = input?.unitId ?? null;
  const categoryAllowed = sql`EXISTS (
    SELECT 1 FROM categories c
    WHERE c.id = ${categoryId} AND (c.owner_id IS NULL OR c.owner_id = ${viewer}))`;
  const [users, groups, members, units] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.currency,
      (SELECT name FROM categories WHERE id = ${categoryId}) AS category_name,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT gm.user_id, u.display_name, (${categoryId === null} OR ${categoryAllowed}) AS category_allowed
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}`,
    tx`SELECT id, name FROM group_units WHERE id = ${unitId} AND group_id = ${groupId}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (!input) {
    if (invalid) throw invalid;
    badRequest("Invalid expense");
  }
  const unit = unitId === null ? null : units[0];
  if (unitId !== null && !unit) badRequest("Unknown unit for this group");
  const groupCurrency = String(group.currency);
  const effectiveInput = unit ? { ...input, currency: groupCurrency } : input;
  const memberIds = new Set(members.map((member) => Number(member.user_id)));
  if (!memberIds.has(effectiveInput.payerId)) badRequest("Payer must be a group member");
  const participantIds = effectiveInput.participants.map((participant) => participant.userId);
  for (const participantId of participantIds) {
    if (!memberIds.has(participantId)) badRequest("All participants must be group members");
  }
  if (new Set(participantIds).size !== participantIds.length) badRequest("Duplicate participants");
  if (categoryId !== null && !members[0]?.category_allowed) badRequest("Unknown category");
  const shares = validateExpenseShares(memberIds, effectiveInput);
  const { cents: convertedCents, rate } = unit
    ? { cents: input.amountCents, rate: 1 }
    : await convert(input.amountCents, input.currency, groupCurrency);
  const unitName = unit ? String(unit.name) : null;
  const amountText = formatDenomination(input.amountCents, unit
    ? { kind: "unit", unitId: Number(unit.id), name: String(unit.name) }
    : { kind: "money", currency: input.currency });
  const actionText = `added "${input.title}" (${amountText})`;
  const summary = `${String(user.display_name)} ${actionText}`;
  const data = activityData({}, actionText);
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH share_rows AS (
      SELECT x.user_id, x.share_cents, x.raw_input
      FROM jsonb_to_recordset(${sharesJson(shares, effectiveInput)}::jsonb)
        AS x(user_id bigint, share_cents bigint, raw_input numeric)
    ),
    members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${effectiveInput.payerId}
      )
      AND EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${viewer}
      )
      AND (
        ${categoryId}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM categories
          WHERE id = ${categoryId} AND (owner_id IS NULL OR owner_id = ${viewer})
        )
      )
      AND (
        ${unitId}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_units
          WHERE id = ${unitId} AND group_id = ${groupId}
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM share_rows sr
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = sr.user_id
        )
      )
    ),
    e AS (
      INSERT INTO expenses (group_id, title, amount_cents, currency, converted_cents, fx_rate,
        expense_date, payer_id, category_id, notes, split_method, itemized_tax_cents,
        itemized_tip_cents, unit_id, created_by)
      SELECT ${groupId}, ${effectiveInput.title}, ${effectiveInput.amountCents}, ${effectiveInput.currency}, ${convertedCents},
        ${rate}, ${effectiveInput.date}, ${effectiveInput.payerId}, ${categoryId}, ${effectiveInput.notes},
        ${effectiveInput.splitMethod}, ${itemizedTaxCents(effectiveInput)}, ${itemizedTipCents(effectiveInput)},
        ${unitId}, ${Number(user.id)}
      FROM members_ok
      RETURNING id,
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token
    ),
    s AS (
      INSERT INTO expense_shares (expense_id, user_id, share_cents, raw_input)
      SELECT e.id, x.user_id, x.share_cents, x.raw_input
      FROM e, share_rows x
      RETURNING 1
    ),
    it AS (
      INSERT INTO expense_items (expense_id, name, amount_cents, participant_ids)
      SELECT e.id, x.name, x.amount_cents,
        ARRAY(SELECT jsonb_array_elements_text(x.participant_ids)::bigint)
      FROM e, jsonb_to_recordset(${itemsJson(effectiveInput)}::jsonb)
        AS x(name text, amount_cents bigint, participant_ids jsonb)
      RETURNING 1
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${Number(user.id)}, 'expense.added', ${summary},
        jsonb_set(${data}::jsonb, '{expenseId}', to_jsonb(e.id))
      FROM e
      RETURNING 1
    )
    SELECT e.id, e.updated_at_token FROM e`,
  ]);
  if (!rows[0]) badRequest("Payer and participants must be group members");
  const convertedShares = convertExpenseShares({
    amountCents: effectiveInput.amountCents,
    convertedCents,
    currency: effectiveInput.currency,
    shares: [...shares.entries()].map(([userId, shareCents]) => ({ userId, shareCents })),
  });
  const memberNames = new Map(members.map((member) => [Number(member.user_id), String(member.display_name)]));
  return {
    id: Number(rows[0].id),
    expense: {
      id: Number(rows[0].id),
      title: effectiveInput.title,
      amountCents: effectiveInput.amountCents,
      currency: effectiveInput.currency,
      convertedCents,
      date: effectiveInput.date,
      payerId: effectiveInput.payerId,
      payerName: memberNames.get(effectiveInput.payerId) ?? "",
      categoryName: (group.category_name as string | null) ?? null,
      unitId,
      unitName,
      updatedAt: versionToken(rows[0].updated_at_token),
      attachmentCount: 0,
      shares: [...shares.entries()].map(([userId, shareCents]) => ({
        userId,
        shareCents,
        convertedShareCents: convertedShares.get(userId)?.cents ?? shareCents,
      })),
    },
  };
}

/** Reads the expense as it stands, with the display names the activity feed needs. */
async function loadExpenseSnapshot(expenseId: number): Promise<ExpenseSnapshot | null> {
  const rows = await sql`
    SELECT e.title, e.amount_cents, e.currency, e.notes, e.split_method, gu.name AS unit_name,
      to_char(e.expense_date, 'YYYY-MM-DD') AS date,
      pu.display_name AS payer_name, c.name AS category_name,
      COALESCE(
        jsonb_agg(
          jsonb_build_object('userId', es.user_id, 'name', su.display_name,
            'shareCents', es.share_cents, 'rawInput', es.raw_input)
        ) FILTER (WHERE es.user_id IS NOT NULL), '[]'::jsonb) AS shares
    FROM expenses e
    JOIN users pu ON pu.id = e.payer_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    LEFT JOIN expense_shares es ON es.expense_id = e.id
    LEFT JOIN users su ON su.id = es.user_id
    WHERE e.id = ${expenseId}
    GROUP BY e.id, pu.display_name, c.name, gu.name`;
  const r = rows[0];
  if (!r) return null;
  return {
    title: r.title as string,
    amountCents: Number(r.amount_cents),
    currency: r.currency as string,
    unitName: (r.unit_name as string | null) ?? null,
    date: r.date as string,
    payerName: r.payer_name as string,
    categoryName: (r.category_name as string | null) ?? null,
    notes: (r.notes as string | null) ?? "",
    splitMethod: r.split_method as string,
    shares: (r.shares as { userId: number; name: string; shareCents: number; rawInput: string | number | null }[])
      .map((s) => ({
        userId: Number(s.userId),
        name: s.name,
        shareCents: Number(s.shareCents),
        rawInput: s.rawInput === null ? null : Number(s.rawInput),
      })),
  };
}

function nextExpenseSnapshotFromNames(
  input: ExpenseInput,
  shares: Map<number, number>,
  unitName: string | null,
  nameById: Map<number, string>,
  categoryName: string | null,
): ExpenseSnapshot {
  const rawByUser = new Map(input.participants.map((p) => [p.userId, p.value ?? null]));
  return {
    title: input.title,
    amountCents: input.amountCents,
    currency: input.currency,
    unitName,
    date: input.date,
    payerName: nameById.get(input.payerId) ?? "",
    categoryName,
    notes: input.notes,
    splitMethod: input.splitMethod,
    shares: [...shares.entries()].map(([userId, cents]) => ({
      userId,
      name: nameById.get(userId) ?? "",
      shareCents: cents,
      rawInput: rawByUser.get(userId) ?? null,
    })),
  };
}

async function nextExpenseSnapshot(
  input: ExpenseInput,
  shares: Map<number, number>,
  unitName: string | null = null
): Promise<ExpenseSnapshot> {
  const userIds = [...new Set([input.payerId, ...shares.keys()])];
  const [context] = await sql`
    SELECT (
      SELECT jsonb_agg(jsonb_build_object('id', id, 'display_name', display_name))
      FROM users WHERE id = ANY(${userIds})
    ) AS people, (
      SELECT name FROM categories WHERE id = ${input.categoryId ?? null}
    ) AS category_name`;
  const people = (context.people ?? []) as { id: number; display_name: string }[];
  const nameById = new Map(people.map((p) => [Number(p.id), p.display_name as string]));
  return nextExpenseSnapshotFromNames(
    input,
    shares,
    unitName,
    nameById,
    (context.category_name as string | null) ?? null
  );
}

export type ExpenseEditPrefetch = {
  unit: { id: number; name: string } | null;
  memberIds: Set<number>;
  memberNames: Map<number, string>;
  categoryAllowed: boolean;
  categoryName: string | null;
  before: ExpenseSnapshot | null;
};

export async function updateExpenseWithActivity(
  expenseId: number,
  groupId: number,
  groupCurrency: string,
  user: { id: number; displayName: string },
  input: ExpenseInput,
  prev: { amountCents: number; currency: string; convertedCents: number; fxRate: number },
  prefetch?: ExpenseEditPrefetch
) {
  const unit = prefetch
    ? prefetch.unit
    : input.unitId != null ? await requireGroupUnit(groupId, input.unitId) : null;
  const effectiveInput = unit ? { ...input, currency: groupCurrency } : input;
  const memberIds = prefetch
    ? assertExpenseActors(prefetch.memberIds, effectiveInput, prefetch.categoryAllowed)
    : await validateExpenseActors(groupId, user.id, effectiveInput);
  let shares = validateExpenseShares(memberIds, effectiveInput);
  const before = prefetch ? prefetch.before : await loadExpenseSnapshot(expenseId);
  if (effectiveInput.splitMethod !== "itemized" && before?.amountCents === effectiveInput.amountCents &&
    before.currency === effectiveInput.currency && before.splitMethod === effectiveInput.splitMethod &&
    before.shares.length === effectiveInput.participants.length && before.shares.every((share) =>
      effectiveInput.participants.some((p) => p.userId === share.userId &&
        (effectiveInput.splitMethod === "equal" || (p.value ?? null) === share.rawInput)))) {
    shares = new Map(before.shares.map((s) => [s.userId, s.shareCents]));
  }
  let convertedCents = unit ? input.amountCents : prev.convertedCents;
  let rate = unit ? 1 : prev.fxRate;
  if (!unit && (input.amountCents !== prev.amountCents || input.currency !== prev.currency)) {
    const c = await convert(effectiveInput.amountCents, effectiveInput.currency, groupCurrency);
    convertedCents = c.cents;
    rate = c.rate;
  }
  const after = prefetch
    ? nextExpenseSnapshotFromNames(effectiveInput, shares, unit?.name ?? null, prefetch.memberNames, prefetch.categoryName)
    : await nextExpenseSnapshot(effectiveInput, shares, unit?.name ?? null);
  const changes: Change[] = before ? diffExpense(before, after) : [];
  const amountText = formatDenomination(effectiveInput.amountCents, unit
    ? { kind: "unit", unitId: unit.id, name: unit.name }
    : { kind: "money", currency: effectiveInput.currency });
  const actionText = `edited "${effectiveInput.title}" (${amountText})`;
  const summary = `${user.displayName} ${actionText}`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH share_rows AS (
      SELECT x.user_id, x.share_cents, x.raw_input
      FROM jsonb_to_recordset(${sharesJson(shares, effectiveInput)}::jsonb)
        AS x(user_id bigint, share_cents bigint, raw_input numeric)
    ),
    existing_members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${user.id}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT e.payer_id AS user_id
          FROM expenses e
          WHERE e.id = ${expenseId} AND e.group_id = ${groupId}
          UNION
          SELECT es.user_id
          FROM expense_shares es
          JOIN expenses e ON e.id = es.expense_id
          WHERE e.id = ${expenseId} AND e.group_id = ${groupId}
        ) existing_participants
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = existing_participants.user_id
        )
      )
    ),
    members_ok AS (
      SELECT 1
      FROM existing_members_ok
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${effectiveInput.payerId}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM share_rows sr
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = sr.user_id
        )
      )
    ),
    upd AS (
      UPDATE expenses SET title = ${effectiveInput.title}, amount_cents = ${effectiveInput.amountCents},
        currency = ${effectiveInput.currency}, converted_cents = ${convertedCents}, fx_rate = ${rate},
        expense_date = ${effectiveInput.date}, payer_id = ${effectiveInput.payerId},
        category_id = ${effectiveInput.categoryId ?? null}, notes = ${effectiveInput.notes},
        split_method = ${effectiveInput.splitMethod}, itemized_tax_cents = ${itemizedTaxCents(effectiveInput)},
        itemized_tip_cents = ${itemizedTipCents(effectiveInput)},
        unit_id = ${effectiveInput.unitId ?? null}, updated_at = now()
      FROM members_ok
      WHERE id = ${expenseId} AND group_id = ${groupId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${effectiveInput.expectedUpdatedAt}
      RETURNING id
    ),
    shares_changed AS (
      SELECT upd.id
      FROM upd
      WHERE EXISTS (
        SELECT 1
        FROM (
          SELECT es.user_id, es.share_cents, es.raw_input
          FROM expense_shares es
          WHERE es.expense_id = upd.id
        ) cur
        FULL OUTER JOIN share_rows x ON x.user_id = cur.user_id
        WHERE cur.user_id IS NULL
           OR x.user_id IS NULL
           OR cur.share_cents IS DISTINCT FROM x.share_cents
           OR cur.raw_input IS DISTINCT FROM x.raw_input
      )
    ),
    del_s AS (
      DELETE FROM expense_shares es
      USING shares_changed sc
      WHERE es.expense_id = sc.id
      RETURNING 1
    ),
    del_i AS (
      DELETE FROM expense_items ei
      USING upd
      WHERE ei.expense_id = upd.id
      RETURNING 1
    ),
    ins_s AS (
      INSERT INTO expense_shares (expense_id, user_id, share_cents, raw_input)
      SELECT sc.id, x.user_id, x.share_cents, x.raw_input
      FROM shares_changed sc
      CROSS JOIN (SELECT count(*) FROM del_s) deleted
      CROSS JOIN share_rows x
      RETURNING 1
    ),
    ins_i AS (
      INSERT INTO expense_items (expense_id, name, amount_cents, participant_ids)
      SELECT upd.id, x.name, x.amount_cents,
        ARRAY(SELECT jsonb_array_elements_text(x.participant_ids)::bigint)
      FROM upd
      CROSS JOIN (SELECT count(*) FROM del_i) deleted
      CROSS JOIN jsonb_to_recordset(${itemsJson(effectiveInput)}::jsonb)
        AS x(name text, amount_cents bigint, participant_ids jsonb)
      RETURNING 1
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${user.id}, 'expense.edited', ${summary},
        jsonb_set(${activityData(changes.length ? { changes } : {}, actionText)}::jsonb, '{expenseId}', to_jsonb(upd.id))
      FROM upd
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM upd)::int AS updated`,
  ]);
  if (Number(rows[0]?.updated ?? 0) === 0) badRequest("Expense changed, refresh and try again");
}

export async function updateExpenseByIdWithActivity(
  token: string,
  rawExpenseId: string,
  input: ExpenseInput | null,
  invalid?: unknown,
) {
  const parsed = Number(rawExpenseId);
  const validId = Number.isInteger(parsed);
  const expenseId = validId ? parsed : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const categoryId = input?.categoryId ?? null;
  const requestedUnitId = input?.unitId ?? null;
  const unitFromExpense = input?.unitId === undefined;
  const categoryAllowed = sql`EXISTS (
    SELECT 1 FROM categories c
    WHERE c.id = ${categoryId} AND (c.owner_id IS NULL OR c.owner_id = ${viewer}))`;
  const [users, , rows, members, units, categories] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT pg_advisory_xact_lock(e.group_id::int) FROM expenses e WHERE e.id = ${expenseId}`,
    tx`
    SELECT e.group_id, g.currency AS group_currency, e.amount_cents, e.currency, e.unit_id,
      e.converted_cents, e.fx_rate, e.title, e.notes, e.split_method,
      to_char(e.expense_date, 'YYYY-MM-DD') AS date,
      to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at,
      pu.display_name AS payer_name, c.name AS category_name, gu.name AS unit_name,
      COALESCE(
        jsonb_agg(
          jsonb_build_object('userId', es.user_id, 'name', su.display_name,
            'shareCents', es.share_cents, 'rawInput', es.raw_input)
        ) FILTER (WHERE es.user_id IS NOT NULL), '[]'::jsonb) AS shares,
      EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = e.group_id AND user_id = ${viewer}
      ) AS is_member
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    JOIN users pu ON pu.id = e.payer_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    LEFT JOIN expense_shares es ON es.expense_id = e.id
    LEFT JOIN users su ON su.id = es.user_id
    WHERE e.id = ${expenseId}
    GROUP BY e.id, g.currency, pu.display_name, c.name, gu.name`,
    tx`SELECT gm.user_id, u.display_name, (${categoryId === null} OR ${categoryAllowed}) AS category_allowed
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = (SELECT group_id FROM expenses WHERE id = ${expenseId})`,
    tx`SELECT id, name FROM group_units
      WHERE group_id = (SELECT group_id FROM expenses WHERE id = ${expenseId})
        AND id = CASE WHEN ${unitFromExpense} THEN (SELECT unit_id FROM expenses WHERE id = ${expenseId})
          ELSE ${requestedUnitId}::bigint END`,
    tx`SELECT name FROM categories WHERE id = ${categoryId}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!validId) notFound();
  if (!input) {
    if (invalid) throw invalid;
    badRequest("Invalid expense");
  }
  if (!input.expectedUpdatedAt) badRequest("Expense changed, refresh and try again");
  if (rows.length === 0) notFound("Expense not found");
  const e = rows[0];
  if (!e.is_member) forbidden();
  if (versionToken(e.updated_at) !== input.expectedUpdatedAt) {
    badRequest("Expense changed, refresh and try again");
  }
  const unitId = input.unitId === undefined
    ? (e.unit_id === null ? null : Number(e.unit_id))
    : input.unitId;
  const unit = unitId === null ? null : (units[0]
    ? { id: Number(units[0].id), name: String(units[0].name) }
    : null);
  if (unitId !== null && !unit) badRequest("Unknown unit for this group");
  const memberNames = new Map(members.map((member) => [Number(member.user_id), String(member.display_name)]));
  const before: ExpenseSnapshot = {
    title: String(e.title),
    amountCents: Number(e.amount_cents),
    currency: String(e.currency),
    unitName: (e.unit_name as string | null) ?? null,
    date: String(e.date),
    payerName: String(e.payer_name),
    categoryName: (e.category_name as string | null) ?? null,
    notes: (e.notes as string | null) ?? "",
    splitMethod: String(e.split_method),
    shares: (e.shares as { userId: number; name: string; shareCents: number; rawInput: string | number | null }[])
      .map((share) => ({
        userId: Number(share.userId),
        name: share.name,
        shareCents: Number(share.shareCents),
        rawInput: share.rawInput === null ? null : Number(share.rawInput),
      })),
  };
  await updateExpenseWithActivity(expenseId, Number(e.group_id), e.group_currency as string,
    { id: Number(user.id), displayName: String(user.display_name) }, { ...input, unitId }, {
    amountCents: Number(e.amount_cents),
    currency: e.currency as string,
    convertedCents: Number(e.converted_cents),
    fxRate: Number(e.fx_rate),
  }, {
    unit,
    memberIds: new Set(memberNames.keys()),
    memberNames,
    categoryAllowed: Boolean(members[0]?.category_allowed),
    categoryName: (categories[0]?.name as string | null) ?? null,
    before,
  });
}

export async function deleteExpenseWithActivity(
  expense: { id: number; groupId: number; title: string; amountCents: number; currency: string;
    unitId?: number | null; unitName?: string | null; expectedUpdatedAt?: string },
  user: { id: number; displayName: string }
) {
  if (!expense.expectedUpdatedAt) badRequest("Expense changed, refresh and try again");
  const amountText = expense.unitId && expense.unitName
    ? formatDenomination(expense.amountCents, { kind: "unit", unitId: expense.unitId, name: expense.unitName })
    : fmtMoney(expense.amountCents, expense.currency);
  const actionText = `deleted "${expense.title}" (${amountText})`;
  const summary = `${user.displayName} ${actionText}`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${expense.groupId}::int)`,
    tx`
    WITH existing_members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${expense.groupId} AND user_id = ${user.id}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT e.payer_id AS user_id
          FROM expenses e
          WHERE e.id = ${expense.id} AND e.group_id = ${expense.groupId}
          UNION
          SELECT es.user_id
          FROM expense_shares es
          JOIN expenses e ON e.id = es.expense_id
          WHERE e.id = ${expense.id} AND e.group_id = ${expense.groupId}
        ) existing_participants
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${expense.groupId} AND gm.user_id = existing_participants.user_id
        )
      )
    ),
    del AS (
      DELETE FROM expenses
      USING existing_members_ok
      WHERE id = ${expense.id} AND group_id = ${expense.groupId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expense.expectedUpdatedAt}
      RETURNING id
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${expense.groupId}, ${user.id}, 'expense.deleted', ${summary},
        ${activityData({}, actionText)}::jsonb
      FROM del
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM del)::int AS deleted`,
  ]);
  if (Number(rows[0]?.deleted ?? 0) === 0) badRequest("Expense changed, refresh and try again");
}

export async function loadExpenseForViewer(token: string, rawExpenseId: string) {
  const parsed = Number(rawExpenseId);
  const expenseId = Number.isInteger(parsed) ? parsed : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT e.*, gu.name AS unit_name,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${viewer}) AS is_member
      FROM expenses e
      LEFT JOIN group_units gu ON gu.id = e.unit_id
      WHERE e.id = ${expenseId}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (rows.length === 0) notFound("Expense not found");
  if (!rows[0].is_member) forbidden();
  return {
    user: { id: Number(user.id), displayName: String(user.display_name) },
    expense: rows[0],
  };
}

export async function deleteExpenseForViewer(
  token: string,
  rawExpenseId: string,
  expectedUpdatedAt: string | undefined,
) {
  const parsed = Number(rawExpenseId);
  const expenseId = Number.isInteger(parsed) ? parsed : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM expenses WHERE id = ${expenseId}`,
    tx`
    WITH expense_row AS (
      SELECT e.id, e.group_id, e.title, e.amount_cents, e.currency, e.unit_id, gu.name AS unit_name,
        to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token
      FROM expenses e
      LEFT JOIN group_units gu ON gu.id = e.unit_id
      WHERE e.id = ${expenseId}
    ),
    member_ok AS (
      SELECT 1 FROM expense_row er
      WHERE EXISTS (
        SELECT 1 FROM group_members gm
        WHERE gm.group_id = er.group_id AND gm.user_id = ${viewer}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM (
          SELECT e.payer_id AS user_id
          FROM expenses e
          WHERE e.id = er.id AND e.group_id = er.group_id
          UNION
          SELECT es.user_id
          FROM expense_shares es
          JOIN expenses e ON e.id = es.expense_id
          WHERE e.id = er.id AND e.group_id = er.group_id
        ) existing_participants
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = er.group_id AND gm.user_id = existing_participants.user_id
        )
      )
    ),
    del AS (
      DELETE FROM expenses
      USING member_ok, expense_row
      WHERE expenses.id = expense_row.id
        AND to_char(expenses.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expectedUpdatedAt ?? ""}
      RETURNING expenses.id
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT er.group_id, ${viewer}, 'expense.deleted',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' deleted "' || er.title || '" (' ||
          CASE WHEN er.unit_id IS NOT NULL AND er.unit_name IS NOT NULL
            THEN trim(trailing '.' FROM trim(trailing '0' FROM to_char(er.amount_cents::numeric / 100, 'FM999999990.00'))) || ' ' || er.unit_name
            ELSE er.currency || ' ' || trim(trailing '.' FROM trim(trailing '0' FROM to_char(er.amount_cents::numeric / 100, 'FM999999990.00')))
          END || ')',
        ${activityData({}, "deleted the expense")}::jsonb
      FROM expense_row er, del
      RETURNING 1
    )
    SELECT
      EXISTS (SELECT 1 FROM expense_row) AS existed,
      EXISTS (SELECT 1 FROM expense_row er WHERE EXISTS (
        SELECT 1 FROM group_members gm WHERE gm.group_id = er.group_id AND gm.user_id = ${viewer}
      )) AS is_member,
      EXISTS (SELECT 1 FROM del) AS deleted`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  return {
    existed: Boolean(rows[0]?.existed) && Number(rows[0]?.existed) !== 0,
    isMember: Boolean(rows[0]?.is_member) && Number(rows[0]?.is_member) !== 0,
    deleted: Number(rows[0]?.deleted ?? 0) > 0,
  };
}

export async function insertExpenseComment(
  expenseId: number,
  author: { id: number; displayName: string },
  body: string
): Promise<{ id: number; createdAt: string } | null> {
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM expenses WHERE id = ${expenseId}`,
    tx`
    WITH accessible_expense AS (
      SELECT e.id
      FROM expenses e
      WHERE e.id = ${expenseId}
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = e.group_id AND user_id = ${author.id}
        )
    )
    INSERT INTO expense_comments (expense_id, author_id, body)
    SELECT id, ${author.id}, ${body}
    FROM accessible_expense
    RETURNING id, created_at`,
  ]);
  return rows[0] ? { id: Number(rows[0].id), createdAt: rows[0].created_at as string } : null;
}

export type RecurringExpenseBody = {
  title: string;
  amountCents: number;
  currency: string;
  unitId?: number | null;
  payerId: number;
  categoryId?: number | null;
  participantIds: number[];
  notes: string;
  cadence: "weekly" | "monthly";
  startDate: string;
};

type InsertedRecurring = { id: number; updatedAt: string };

export type CreatedRecurring = {
  id: number;
  title: string;
  amountCents: number;
  currency: string;
  unitId: number | null;
  unitName: string | null;
  payerId: number;
  payerName: string;
  categoryId: number | null;
  categoryName: string | null;
  participantIds: number[];
  notes: string;
  cadence: "weekly" | "monthly";
  nextDate: string;
  anchorDay: number | null;
  active: boolean;
  updatedAt: string;
};

async function insertRecurringExpenseWithActivity(
  groupId: number,
  user: { id: number; displayName: string },
  currency: string,
  body: RecurringExpenseBody
): Promise<InsertedRecurring> {
  const summary = `${user.displayName} set up a ${body.cadence} recurring expense "${body.title}"`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH participant_rows AS (
      SELECT x.user_id
      FROM jsonb_to_recordset(${memberIdsJson(body.participantIds)}::jsonb) AS x(user_id bigint)
    ),
    members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${body.payerId}
      )
      AND EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${user.id}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM participant_rows pr
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = pr.user_id
        )
      )
    ),
    upd AS (
      INSERT INTO recurring_expenses (group_id, title, amount_cents, currency, payer_id, category_id,
        participant_ids, notes, cadence, next_date, anchor_day, unit_id, created_by)
      SELECT ${groupId}, ${body.title}, ${body.amountCents}, ${currency}, ${body.payerId},
        ${body.categoryId ?? null}, ${body.participantIds}, ${body.notes}, ${body.cadence},
        ${body.startDate}, ${Number(body.startDate.slice(8, 10))}, ${body.unitId ?? null}, ${user.id}
      FROM members_ok
      RETURNING id, updated_at
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${user.id}, 'recurring.created', ${summary}, '{}'::jsonb
      FROM upd
      RETURNING 1
    )
    SELECT id,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token
    FROM upd`,
  ]);
  if (!rows[0]) badRequest("Payer and participants must be group members");
  return { id: Number(rows[0].id), updatedAt: versionToken(rows[0].updated_at_token) };
}

export async function createRecurringExpenseWithActivity(
  groupId: number,
  user: { id: number; displayName: string },
  body: RecurringExpenseBody
): Promise<number> {
  const unit = body.unitId != null ? await requireGroupUnit(groupId, body.unitId) : null;
  const currency = unit ? await groupCurrencyFor(groupId) : body.currency;
  await validateExpenseActors(groupId, user.id, body);
  // Keep zero-decimal (JPY/KRW) recurring amounts on a whole unit so every
  // materialized expense and its equal-split shares stay whole units.
  if (!unit) validateCurrencyAmount(body.amountCents, body.currency);
  return (await insertRecurringExpenseWithActivity(groupId, user, currency, body)).id;
}

export async function createRecurringExpenseForViewer(
  token: string,
  groupId: number,
  body: RecurringExpenseBody | null,
  invalid?: unknown
): Promise<CreatedRecurring> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const categoryId = body?.categoryId ?? null;
  const unitId = body?.unitId ?? null;
  const categoryAllowed = sql`EXISTS (
    SELECT 1 FROM categories c
    WHERE c.id = ${categoryId} AND (c.owner_id IS NULL OR c.owner_id = ${viewer}))`;
  const [users, groups, members, units] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.currency,
      (SELECT name FROM categories WHERE id = ${categoryId}) AS category_name,
      (${categoryId === null} OR ${categoryAllowed}) AS category_allowed,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT gm.user_id, u.display_name
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId}`,
    tx`SELECT id, name FROM group_units WHERE id = ${unitId} AND group_id = ${groupId}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  if (!body) {
    if (invalid) throw invalid;
    badRequest("Invalid recurring expense");
  }
  const unit = unitId === null ? null : units[0];
  if (unitId !== null && !unit) badRequest("Unknown unit for this group");
  const currency = unit ? String(group.currency) : body.currency;
  assertExpenseActors(
    new Set(members.map((member) => Number(member.user_id))),
    body,
    Boolean(group.category_allowed)
  );
  if (!unit) validateCurrencyAmount(body.amountCents, body.currency);
  const inserted = await insertRecurringExpenseWithActivity(
    groupId,
    { id: Number(user.id), displayName: String(user.display_name) },
    currency,
    body
  );
  const memberNames = new Map(members.map((member) => [Number(member.user_id), String(member.display_name)]));
  return {
    id: inserted.id,
    title: body.title,
    amountCents: body.amountCents,
    currency,
    unitId: body.unitId ?? null,
    unitName: unit ? String(unit.name) : null,
    payerId: body.payerId,
    payerName: memberNames.get(body.payerId) ?? "",
    categoryId: body.categoryId ?? null,
    categoryName: (group.category_name as string | null) ?? null,
    participantIds: body.participantIds,
    notes: body.notes,
    cadence: body.cadence,
    nextDate: body.startDate,
    anchorDay: Number(body.startDate.slice(8, 10)),
    active: true,
    updatedAt: inserted.updatedAt,
  };
}

export async function updateRecurringExpenseWithActivity(
  id: number,
  groupId: number,
  user: { id: number; displayName: string },
  body: {
    title: string;
    amountCents: number;
    currency: string;
    unitId?: number | null;
    payerId: number;
    categoryId?: number | null;
    participantIds: number[];
    notes: string;
    cadence: "weekly" | "monthly";
    nextDate: string;
    active: boolean;
    expectedUpdatedAt: string;
  }
) {
  const existing = await sql`
    SELECT unit_id FROM recurring_expenses WHERE id = ${id} AND group_id = ${groupId}`;
  const effectiveUnitId = body.unitId === undefined
    ? (existing[0]?.unit_id == null ? null : Number(existing[0].unit_id))
    : body.unitId;
  const unit = effectiveUnitId != null ? await requireGroupUnit(groupId, effectiveUnitId) : null;
  const currency = unit ? await groupCurrencyFor(groupId) : body.currency;
  await validateExpenseActors(groupId, user.id, body);
  if (!unit) validateCurrencyAmount(body.amountCents, body.currency);
  const summary = `${user.displayName} updated the recurring expense "${body.title}"`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH participant_rows AS (
      SELECT x.user_id
      FROM jsonb_to_recordset(${memberIdsJson(body.participantIds)}::jsonb) AS x(user_id bigint)
    ),
    members_ok AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${body.payerId}
      )
      AND EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${user.id}
      )
      AND NOT EXISTS (
        SELECT 1
        FROM participant_rows pr
        WHERE NOT EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = ${groupId} AND gm.user_id = pr.user_id
        )
      )
    ),
    upd AS (
      UPDATE recurring_expenses r SET
        title = ${body.title}, amount_cents = ${body.amountCents}, currency = ${currency},
        unit_id = CASE WHEN ${body.unitId === undefined} THEN r.unit_id ELSE ${body.unitId ?? null} END,
        payer_id = ${body.payerId}, category_id = ${body.categoryId ?? null},
        participant_ids = ${body.participantIds}, notes = ${body.notes}, cadence = ${body.cadence},
        next_date = ${body.nextDate},
        anchor_day = CASE
          WHEN r.next_date = ${body.nextDate}::date AND r.cadence = ${body.cadence} THEN r.anchor_day
          ELSE ${Number(body.nextDate.slice(8, 10))}
        END,
        active = ${body.active},
        updated_at = now()
      FROM members_ok
      WHERE r.id = ${id} AND r.group_id = ${groupId}
        AND to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${body.expectedUpdatedAt}
      RETURNING id, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${user.id}, 'recurring.updated', ${summary}, '{}'::jsonb
      FROM upd
      RETURNING 1
    ),
    stale AS (
      SELECT 1 FROM recurring_expenses
      WHERE id = ${id}
        AND group_id = ${groupId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') <> ${body.expectedUpdatedAt}
    )
    SELECT (SELECT count(*) FROM upd)::int AS updated,
      EXISTS(SELECT 1 FROM stale) AS stale,
      (SELECT updated_at FROM upd) AS updated_at`,
  ]);
  if (Number(rows[0]?.updated ?? 0) === 0 && rows[0]?.stale) badRequest("Recurring expense changed, refresh and try again");
  if (Number(rows[0]?.updated ?? 0) === 0) badRequest("Payer and participants must be group members");
  return { updatedAt: versionToken(rows[0].updated_at) };
}

export async function stopRecurringExpenseWithActivity(
  id: number,
  groupId: number,
  title: string,
  user: { id: number; displayName: string },
  expectedUpdatedAt: string
) {
  const summary = `${user.displayName} stopped the recurring expense "${title}"`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH upd AS (
      UPDATE recurring_expenses SET active = false, updated_at = now()
      WHERE id = ${id} AND group_id = ${groupId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expectedUpdatedAt}
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${user.id}
        )
      RETURNING id
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${user.id}, 'recurring.stopped', ${summary}, '{}'::jsonb
      FROM upd
      RETURNING 1
    ),
    stale AS (
      SELECT 1 FROM recurring_expenses
      WHERE id = ${id}
        AND group_id = ${groupId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') <> ${expectedUpdatedAt}
    )
    SELECT (SELECT count(*) FROM upd)::int AS updated,
      EXISTS(SELECT 1 FROM stale) AS stale`,
  ]);
  if (Number(rows[0]?.updated ?? 0) === 0 && rows[0]?.stale) badRequest("Recurring expense changed, refresh and try again");
  if (Number(rows[0]?.updated ?? 0) === 0) badRequest("You must be a group member to update recurring expenses");
}

function nextOccurrence(current: string, cadence: string, anchorDay: number): string {
  const d = new Date(current + "T00:00:00Z");
  if (cadence === "weekly") {
    d.setUTCDate(d.getUTCDate() + 7);
  } else {
    // Monthly: advance the month and clamp to the anchor day so "rent on the
    // 31st" never drifts (Jan 31 → Feb 28 → Mar 31).
    const month = d.getUTCMonth() + 1;
    const target = new Date(Date.UTC(d.getUTCFullYear(), month, 1));
    const daysInMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
    target.setUTCDate(Math.min(anchorDay, daysInMonth));
    return target.toISOString().slice(0, 10);
  }
  return d.toISOString().slice(0, 10);
}

async function deactivateRecurringIfSnapshotStillInvalid(
  groupId: number,
  snapshot: {
    id: number;
    currentDate: string;
    title: string;
    amountCents: number;
    currency: string;
    payerId: number;
    categoryId: number | null;
    notes: string;
    cadence: string;
    storedAnchorDay: number | null;
    effectiveAnchorDay: number;
    participantIds: number[];
  }
) {
  await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH participant_rows AS (
      SELECT x.user_id
      FROM jsonb_to_recordset(${memberIdsJson(snapshot.participantIds)}::jsonb) AS x(user_id bigint)
    ),
    stale_invalid AS (
      SELECT 1
      FROM recurring_expenses r
      WHERE r.id = ${snapshot.id}
        AND r.group_id = ${groupId}
        AND r.next_date = ${snapshot.currentDate}
        AND r.active
        AND r.title = ${snapshot.title}
        AND r.amount_cents = ${snapshot.amountCents}
        AND r.currency = ${snapshot.currency}
        AND r.payer_id = ${snapshot.payerId}
        AND r.category_id IS NOT DISTINCT FROM ${snapshot.categoryId}
        AND r.notes = ${snapshot.notes}
        AND r.cadence = ${snapshot.cadence}
        AND r.anchor_day IS NOT DISTINCT FROM ${snapshot.storedAnchorDay}
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(r.participant_ids) AS p(user_id)
          FULL JOIN participant_rows pr USING (user_id)
          WHERE p.user_id IS NULL OR pr.user_id IS NULL
        )
        AND (
          NOT EXISTS (
            SELECT 1 FROM group_members
            WHERE group_id = ${groupId} AND user_id = ${snapshot.payerId}
          )
          OR EXISTS (
            SELECT 1
            FROM participant_rows pr
            WHERE NOT EXISTS (
              SELECT 1 FROM group_members gm
              WHERE gm.group_id = ${groupId} AND gm.user_id = pr.user_id
            )
          )
        )
    )
    , paused AS (
      UPDATE recurring_expenses SET active = false, updated_at = now()
      FROM stale_invalid WHERE id = ${snapshot.id} RETURNING created_by
    )
    INSERT INTO activity(group_id, actor_id, type, summary, data)
    SELECT ${groupId}, created_by, 'recurring.paused',
      'Splitsies paused a recurring expense because a participant is no longer in the group',
      '{"actionText":"paused a recurring expense because a participant is no longer in the group"}'::jsonb
    FROM paused`,
  ]);
}

// The Neon driver parses Postgres DATE columns into JS Date objects (at local
// midnight), so `String(date).slice(0,10)` yields a locale string like
// "Sat Jun 20" and crashes the date math below. Normalize any date value to a
// calendar YYYY-MM-DD using local components, which recover the stored calendar
// date regardless of the server's timezone (the driver parsed it at local
// midnight). A plain "YYYY-MM-DD" string passes through unchanged.
function toYmd(value: unknown): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

// Materialize due recurring expenses for a group, lazily on group view. Each
// period's next_date advance and generated expense insert happen in one SQL
// statement, so process death cannot claim a period without writing it.
export async function materializeRecurring(groupId: number) {
  const due = await sql`
    SELECT r.*, g.currency AS group_currency FROM recurring_expenses r
    JOIN groups g ON g.id = r.group_id
    WHERE r.group_id = ${groupId} AND r.active AND r.next_date <= CURRENT_DATE`;
  for (const r of due) {
    let storedAnchorDay = r.anchor_day === null ? null : Number(r.anchor_day);
    const baseDate = toYmd(r.next_date);
    const effectiveAnchorDay = storedAnchorDay ?? new Date(baseDate + "T00:00:00Z").getUTCDate();
    let current = baseDate;
    for (let i = 0; i < 24; i++) {
      if (new Date(current + "T00:00:00Z").getTime() > Date.now()) break;
      const next = nextOccurrence(current, r.cadence, effectiveAnchorDay);
      const participantIds = (r.participant_ids as number[]).map(Number);
      const participants = participantIds.map((id) => ({ userId: id }));
      const snapshot = {
        id: Number(r.id),
        currentDate: current,
        title: r.title,
        amountCents: Number(r.amount_cents),
        currency: r.currency,
        payerId: Number(r.payer_id),
        categoryId: r.category_id ? Number(r.category_id) : null,
        notes: r.notes,
        cadence: r.cadence as string,
        storedAnchorDay,
        effectiveAnchorDay,
        participantIds,
      };
      try {
        const inserted = await insertExpense(
          groupId,
          r.group_currency,
          Number(r.created_by),
          {
            title: snapshot.title,
            amountCents: snapshot.amountCents,
            currency: snapshot.currency,
            date: current,
            payerId: snapshot.payerId,
            categoryId: snapshot.categoryId,
            notes: snapshot.notes,
            splitMethod: "equal",
            participants,
            unitId: r.unit_id === null ? null : Number(r.unit_id),
          },
          {
            activity: { actorName: "Splitsies", type: "expense.recurring", actionText: `added the recurring expense "${snapshot.title}"` },
            recurring: {
              id: snapshot.id,
              currentDate: current,
              nextDate: next,
              cadence: snapshot.cadence,
              storedAnchorDay: snapshot.storedAnchorDay,
              effectiveAnchorDay: snapshot.effectiveAnchorDay,
            },
          }
        );
        if (inserted === null) {
          // A stale concurrent edit stays untouched. A matching invalid rule pauses with an alert.
          await deactivateRecurringIfSnapshotStillInvalid(groupId, snapshot);
          break;
        }
        storedAnchorDay = effectiveAnchorDay;
      } catch (e) {
        // Log only name+message — never the raw error object, which for a Neon
        // SQL error carries the query text and bound params (matches api.ts).
        console.error(`recurring ${r.id} failed to materialize:`, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
        if (e instanceof ApiError && e.status === 400) {
          // Validation failures (e.g. payer left the group) won't heal on
          // retry: deactivate so the group view doesn't re-attempt forever.
          await deactivateRecurringIfSnapshotStillInvalid(groupId, snapshot);
        }
        break;
      }
      current = next;
    }
  }
}

// Expense reads run their access check and data queries as one read-only
// snapshot in a single round trip; rows are returned only after the check passes.
export const EXPENSE_READ = { isolationLevel: "RepeatableRead", readOnly: true } as const;

export function expenseAccessQuery(tx: NeonQueryFunctionInTransaction<false, false>, expenseId: number, userId: number) {
  return tx`
    SELECT e.group_id,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${userId}) AS is_member
    FROM expenses e WHERE e.id = ${expenseId}`;
}

export function assertExpenseAccess(rows: Record<string, unknown>[]) {
  if (rows.length === 0) notFound("Expense not found");
  if (!rows[0].is_member) forbidden();
}
