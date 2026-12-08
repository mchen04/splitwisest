import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { handler, notFound } from "@/lib/api";
import { requireSessionToken, requireUser } from "@/lib/auth";
import {
  assertExpenseAccess, deleteExpenseWithActivity, ExpenseBody, loadExpenseForViewer,
  updateExpenseByIdWithActivity,
} from "@/lib/expenses";
import { versionToken } from "@/lib/versions";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) {
    await requireUser();
    notFound();
  }
  const { rows: [rows, shares, items, attachments] } = await readSession((userId) => [
    sql`
      SELECT e.*, to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date_text,
        to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token,
        gu.name AS unit_name,
        EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = ${userId}) AS is_member
      FROM expenses e
      LEFT JOIN group_units gu ON gu.id = e.unit_id
      WHERE e.id = ${id}`,
    sql`
      SELECT es.user_id, es.share_cents, es.raw_input, u.display_name
      FROM expense_shares es JOIN users u ON u.id = es.user_id WHERE es.expense_id = ${id}`,
    sql`SELECT id, name, amount_cents, participant_ids FROM expense_items WHERE expense_id = ${id} ORDER BY id`,
    sql`SELECT id, filename, mime FROM attachments WHERE expense_id = ${id} ORDER BY id`,
  ]);
  assertExpenseAccess(rows);
  const e = rows[0];
  return privateJson(req, {
    expense: {
      id,
      groupId: Number(e.group_id),
      title: e.title,
      amountCents: Number(e.amount_cents),
      currency: e.currency,
      convertedCents: Number(e.converted_cents),
      unitId: e.unit_id === null ? null : Number(e.unit_id),
      unitName: e.unit_name ?? null,
      date: e.expense_date_text,
      payerId: Number(e.payer_id),
      categoryId: e.category_id ? Number(e.category_id) : null,
      notes: e.notes,
      splitMethod: e.split_method,
      updatedAt: versionToken(e.updated_at_token),
      itemizedTaxCents: Number(e.itemized_tax_cents ?? 0),
      itemizedTipCents: Number(e.itemized_tip_cents ?? 0),
      shares: shares.map((s) => ({
        userId: Number(s.user_id),
        shareCents: Number(s.share_cents),
        rawInput: s.raw_input === null ? null : Number(s.raw_input),
        displayName: s.display_name,
      })),
      items: items.map((i) => ({
        id: Number(i.id),
        name: i.name,
        amountCents: Number(i.amount_cents),
        participantIds: (i.participant_ids as number[]).map(Number),
      })),
      attachments: attachments.map((a) => ({ id: Number(a.id), filename: a.filename, mime: a.mime })),
    },
  });
});

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const parsed = ExpenseBody.safeParse(await req.json().catch(() => null));
  await updateExpenseByIdWithActivity(
    token,
    (await params).id,
    parsed.success ? parsed.data : null,
    parsed.success ? undefined : parsed.error,
  );
  return NextResponse.json({ ok: true });
});

export const DELETE = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const { user, expense: e } = await loadExpenseForViewer(token, rawId);
  const id = Number(rawId);
  const expectedUpdatedAt = req.nextUrl.searchParams.get("expectedUpdatedAt") ?? undefined;
  await deleteExpenseWithActivity({
    id,
    groupId: Number(e.group_id),
    title: e.title,
    amountCents: Number(e.amount_cents),
    currency: e.currency,
    unitId: e.unit_id === null ? null : Number(e.unit_id),
    unitName: e.unit_name ?? null,
    expectedUpdatedAt,
  }, user);
  return NextResponse.json({ ok: true });
});
