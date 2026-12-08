import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { ApiError, badRequest, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken, requireUser } from "@/lib/auth";
import { sql } from "@/lib/db";
import {
  deleteGroupObligationForViewer,
  groupObligationQuery,
  mapGroupObligation,
  updateGroupObligation,
} from "@/lib/group-obligations";
import { GROUP_BALANCE_RECORD_CONFLICT } from "@/lib/group-obligation-math";
import { GroupObligationBody } from "@/lib/group-obligation-schema";
import { VersionToken, versionToken } from "@/lib/versions";

type Ctx = { params: Promise<{ id: string }> };

export const GET = privateHandler(async (req: NextRequest, { params }: Ctx) => {
  const raw = (await params).id;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    await requireUser();
    notFound();
  }
  const { rows: [rows] } = await readSession((userId) => [groupObligationQuery(parsed, userId)]);
  const balance = mapGroupObligation(parsed, rows);
  return privateJson(req, { balance });
});

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsedId = Number(rawId);
  const id = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, obligationRows, memberRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    groupObligationQuery(id, viewer, tx),
    tx`SELECT gm.user_id FROM group_members gm
      JOIN group_obligations go ON go.group_id = gm.group_id
      WHERE go.id = ${id}`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  let current;
  try {
    current = mapGroupObligation(id, obligationRows);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) badRequest(GROUP_BALANCE_RECORD_CONFLICT);
    throw error;
  }
  const input = GroupObligationBody.parse(await req.json());
  try {
    await updateGroupObligation(
      id,
      current.groupId,
      current.currency,
      { id: Number(user.id), displayName: String(user.display_name) },
      input,
      current,
      new Set(memberRows.map((row) => Number(row.user_id))),
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) badRequest(GROUP_BALANCE_RECORD_CONFLICT);
    throw error;
  }
  const [updated] = await sql`
    SELECT title, amount_cents,
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token
    FROM group_obligations WHERE id = ${id}`;
  return NextResponse.json({
    ok: true,
    title: updated ? updated.title : input.title,
    amountCents: updated ? Number(updated.amount_cents) : input.amountCents,
    updatedAt: versionToken(updated?.updated_at_token),
  });
});

export const DELETE = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const rawId = (await params).id;
  const parsedId = Number(rawId);
  if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
    await requireUser();
    notFound();
  }
  const parsedVersion = VersionToken.safeParse(req.nextUrl.searchParams.get("expectedUpdatedAt"));
  const result = await deleteGroupObligationForViewer(
    token,
    parsedId,
    parsedVersion.success ? parsedVersion.data : "",
  );
  if (!parsedVersion.success) throw parsedVersion.error;
  if (!result.removed) badRequest("Group balance changed, refresh and try again");
  return NextResponse.json({ ok: true });
});
