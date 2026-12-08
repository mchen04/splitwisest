import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readGroup } from "@/app/api/_lib/read-group";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest, forbidden, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { recordGroupSettlementForViewer, settlementFields } from "@/lib/settlements";
import { versionToken } from "@/lib/versions";
import { suggestSettlements } from "@/lib/balances";

type Ctx = { params: Promise<{ id: string }> };

const Body = z.object({
  payerId: z.number().int().positive(),
  recipientId: z.number().int().positive(),
  settleFullBalance: z.boolean().optional().default(false),
  ...settlementFields,
});

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const limit = Math.min(Math.max(Number(req.nextUrl.searchParams.get("limit")) || 50, 1), 200);
  const rawId = req.nextUrl.searchParams.get("id");
  const requestedId = rawId === null ? null : Number(rawId);
  const settlementId = requestedId !== null && Number.isSafeInteger(requestedId) && requestedId > 0
    ? requestedId
    : null;
  if (rawId !== null && settlementId === null) {
    await readGroup((await params).id);
    return privateJson(req, { hasMore: false, settlements: [] });
  }
  const { rows: [rows] } = await readGroup((await params).id, (groupId) => [sql`
    SELECT s.id, s.payer_id, s.recipient_id, s.amount_cents, s.currency, s.converted_cents,
      s.unit_id, gu.name AS unit_name,
      s.settled_date, s.note, s.updated_at,
      to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token,
      p.display_name AS payer_name, r.display_name AS recipient_name
    FROM settlements s
    LEFT JOIN group_units gu ON gu.id = s.unit_id
    JOIN users p ON p.id = s.payer_id JOIN users r ON r.id = s.recipient_id
    WHERE s.group_id = ${groupId}
      AND (${settlementId}::bigint IS NULL OR s.id = ${settlementId})
    ORDER BY s.settled_date DESC, s.id DESC LIMIT ${limit + 1}`]);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return privateJson(req, {
    hasMore,
    settlements: page.map((s) => ({
      id: Number(s.id),
      payerId: Number(s.payer_id),
      recipientId: Number(s.recipient_id),
      payerName: s.payer_name,
      recipientName: s.recipient_name,
      amountCents: Number(s.amount_cents),
      currency: s.currency,
      convertedCents: Number(s.converted_cents),
      unitId: s.unit_id === null ? null : Number(s.unit_id),
      unitName: s.unit_name ?? null,
      date: s.settled_date,
      note: s.note,
      updatedAt: versionToken(s.updated_at_token),
    })),
  });
});

export const POST = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsedGroupId = Number(rawId);
  const groupId = Number.isInteger(parsedGroupId) ? parsedGroupId : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groups, balanceRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name, g.currency, g.invite_code, g.created_by, g.auto_reconcile_units,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.id = ${groupId}`,
    tx`SELECT user_id, net_cents FROM group_balance_rows(${groupId}) ORDER BY display_name, user_id`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(parsedGroupId)) notFound();
  const group = groups[0];
  if (!group) notFound();
  if (!group.is_member) forbidden("You are not a member of this group");
  const body = Body.parse(await req.json());
  if (body.payerId === body.recipientId) badRequest("Payer and recipient must be different");
  let expectedBalances: [number, number][] | undefined;
  if (body.settleFullBalance && body.unitId == null) {
    const balances = balanceRows.map((row) => ({
      userId: Number(row.user_id),
      displayName: "",
      netCents: Number(row.net_cents),
    }));
    const transfer = suggestSettlements(balances).find(
      (item) => item.from === body.payerId && item.to === body.recipientId
    );
    if (!transfer || transfer.amountCents !== body.amountCents || body.currency !== group.currency) {
      badRequest("This balance changed. Refresh and try again");
    }
    expectedBalances = balances
      .map((item): [number, number] => [item.userId, item.netCents])
      .sort((a, b) => a[0] - b[0]);
  }
  const settlement = await recordGroupSettlementForViewer(token, groupId, group.currency as string, body, expectedBalances);
  if (!settlement.id) {
    badRequest(expectedBalances ? "This balance changed. Refresh and try again" : "Both people must be group members");
  }
  return NextResponse.json({ id: settlement.id, updatedAt: settlement.updatedAt });
});
