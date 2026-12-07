import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readGroup } from "@/app/api/_lib/read-group";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/db";
import { handler, intParam, likeEscape, dateParam } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import { createExpenseWithActivity, ExpenseBody, materializeRecurring } from "@/lib/expenses";
import { finishGroupExpensePage, groupExpensePage } from "@/lib/group-expense-page";
import { parseGroupId, requireGroupMember } from "@/lib/groups";
import { versionToken } from "@/lib/versions";

type Ctx = { params: Promise<{ id: string }> };

function buildCompleteQuery(groupId: ReturnType<typeof sql> | number) {
  return sql`
    SELECT e.converted_cents, to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date_text, p.display_name AS payer_name,
      c.name AS category_name, e.unit_id, gu.name AS unit_name
    FROM expenses e
    JOIN users p ON p.id = e.payer_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    WHERE e.group_id = ${groupId}`;
}

function buildPageQuery(
  groupId: ReturnType<typeof sql> | number,
  filters: { text: string | null; categoryId: number | null; payerId: number | null; from: string | null; to: string | null },
  limit: number,
  offset: number,
) {
  const { text, categoryId, payerId, from, to } = filters;
  return sql`
    SELECT e.id, e.title, e.amount_cents, e.currency, e.converted_cents,
      to_char(e.expense_date, 'YYYY-MM-DD') AS expense_date_text,
      e.payer_id,
      to_char(e.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token,
      p.display_name AS payer_name, c.name AS category_name,
      e.unit_id, gu.name AS unit_name,
      (SELECT COUNT(*) FROM attachments a WHERE a.expense_id = e.id) AS attachment_count,
      CASE WHEN e.converted_cents = e.amount_cents AND (e.unit_id IS NOT NULL OR g.currency NOT IN ('JPY', 'KRW'))
        THEN (SELECT json_agg(json_build_object('userId', es.user_id, 'shareCents', es.share_cents,
          'convertedShareCents', es.share_cents))
          FROM expense_shares es WHERE es.expense_id = e.id)
        ELSE (SELECT json_agg(json_build_object('userId', a.user_id, 'shareCents', a.share_cents,
          'convertedShareCents', a.converted_share_cents))
          FROM (
            SELECT es.user_id, es.share_cents,
              ((div(es.share_cents::numeric * e.converted_cents,
                e.amount_cents::numeric * CASE WHEN e.unit_id IS NULL AND g.currency IN ('JPY', 'KRW') THEN 100::bigint ELSE 1::bigint END)
                + CASE WHEN row_number() OVER (
                      ORDER BY mod(es.share_cents::numeric * e.converted_cents,
                        e.amount_cents::numeric * CASE WHEN e.unit_id IS NULL AND g.currency IN ('JPY', 'KRW') THEN 100::bigint ELSE 1::bigint END) DESC, es.user_id)
                    <= e.converted_cents / CASE WHEN e.unit_id IS NULL AND g.currency IN ('JPY', 'KRW') THEN 100::bigint ELSE 1::bigint END
                      - sum(div(es.share_cents::numeric * e.converted_cents,
                        e.amount_cents::numeric * CASE WHEN e.unit_id IS NULL AND g.currency IN ('JPY', 'KRW') THEN 100::bigint ELSE 1::bigint END)) OVER ()
                  THEN 1 ELSE 0 END) * CASE WHEN e.unit_id IS NULL AND g.currency IN ('JPY', 'KRW') THEN 100::bigint ELSE 1::bigint END)::bigint AS converted_share_cents
            FROM expense_shares es WHERE es.expense_id = e.id
          ) a)
      END AS shares
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    JOIN users p ON p.id = e.payer_id
    LEFT JOIN categories c ON c.id = e.category_id
    LEFT JOIN group_units gu ON gu.id = e.unit_id
    WHERE e.group_id = ${groupId}
      AND (${text}::text IS NULL OR e.title ILIKE '%' || ${text} || '%' ESCAPE '\' OR e.notes ILIKE '%' || ${text} || '%' ESCAPE '\')
      AND (${categoryId}::bigint IS NULL OR e.category_id = ${categoryId})
      AND (${payerId}::bigint IS NULL OR e.payer_id = ${payerId})
      AND (${from}::date IS NULL OR e.expense_date >= ${from}::date)
      AND (${to}::date IS NULL OR e.expense_date <= ${to}::date)
    ORDER BY e.expense_date DESC, e.id DESC
    LIMIT ${limit} OFFSET ${offset}`;
}

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const q = req.nextUrl.searchParams;
  const filters = {
    text: likeEscape(q.get("q")),
    categoryId: intParam(q.get("categoryId")),
    payerId: intParam(q.get("payerId")),
    from: dateParam(q.get("from")),
    to: dateParam(q.get("to")),
  };
  const pageRequest = groupExpensePage(q);
  const queryLimit = pageRequest.sqlLimit ?? pageRequest.limit + 1;

  const { group, recurringDue, rows: [initialRows] } = await readGroup((await params).id, (groupId) => [
    pageRequest.complete
      ? buildCompleteQuery(groupId)
      : buildPageQuery(groupId, filters, queryLimit, pageRequest.offset),
  ]);

  let rows = initialRows;
  if (recurringDue) {
    await materializeRecurring(group.id);
    rows = pageRequest.complete
      ? await buildCompleteQuery(group.id)
      : await buildPageQuery(group.id, filters, queryLimit, pageRequest.offset);
  }

  if (pageRequest.complete) {
    return privateJson(req, {
      hasMore: false,
      expenses: rows.map((e) => ({
        convertedCents: Number(e.converted_cents),
        date: e.expense_date_text,
        payerName: e.payer_name,
        categoryName: e.category_name,
        unitId: e.unit_id === null ? null : Number(e.unit_id),
        unitName: e.unit_name ?? null,
      })),
    });
  }

  const page = finishGroupExpensePage(rows, pageRequest);

  return privateJson(req, {
    hasMore: page.hasMore,
    expenses: page.items.map((e) => ({
      id: Number(e.id),
      title: e.title,
      amountCents: Number(e.amount_cents),
      currency: e.currency,
      convertedCents: Number(e.converted_cents),
      date: e.expense_date_text,
      payerId: Number(e.payer_id),
      payerName: e.payer_name,
      categoryName: e.category_name,
      unitId: e.unit_id === null ? null : Number(e.unit_id),
      unitName: e.unit_name ?? null,
      updatedAt: versionToken(e.updated_at_token),
      attachmentCount: Number(e.attachment_count),
      shares: e.shares ?? [],
    })),
  });
});

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const groupId = parseGroupId((await params).id);
  const group = await requireGroupMember(groupId, user.id);

  const input = ExpenseBody.parse(await req.json());
  const expenseId = await createExpenseWithActivity(groupId, group.currency, user, input);
  return NextResponse.json({ id: expenseId });
});
