import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { ApiError, badRequest, handler, notFound } from "@/lib/api";
import { requireUser } from "@/lib/auth";
import {
  deleteGroupObligation,
  groupObligationQuery,
  loadGroupObligation,
  mapGroupObligation,
  updateGroupObligation,
} from "@/lib/group-obligations";
import { GROUP_BALANCE_RECORD_CONFLICT } from "@/lib/group-obligation-math";
import { GroupObligationBody } from "@/lib/group-obligation-schema";
import { VersionToken } from "@/lib/versions";

type Ctx = { params: Promise<{ id: string }> };

function balanceId(raw: string) {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) notFound();
  return id;
}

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
  const user = await requireUser();
  const id = balanceId((await params).id);
  let current;
  try {
    current = await loadGroupObligation(id, user.id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) badRequest(GROUP_BALANCE_RECORD_CONFLICT);
    throw error;
  }
  const input = GroupObligationBody.parse(await req.json());
  await updateGroupObligation(id, current.groupId, current.currency, user, input, current);
  return NextResponse.json({ ok: true });
});

export const DELETE = handler(async (req: NextRequest, { params }: Ctx) => {
  const user = await requireUser();
  const id = balanceId((await params).id);
  const current = await loadGroupObligation(id, user.id);
  const expectedUpdatedAt = VersionToken.parse(req.nextUrl.searchParams.get("expectedUpdatedAt"));
  await deleteGroupObligation(id, current.groupId, user, expectedUpdatedAt);
  return NextResponse.json({ ok: true });
});
