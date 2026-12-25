import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import {
  deleteSettlementForViewer,
  loadSettlementForViewer,
  settlementFields,
  settlementVersionField,
  updateSettlementForViewer,
} from "@/lib/settlements";
import { convert } from "@/lib/fx";

type Ctx = { params: Promise<{ id: string }> };

const PatchBody = z.object({ ...settlementFields, ...settlementVersionField });

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const id = Number((await params).id);
  const loaded = await loadSettlementForViewer(token, id);
  const s = loaded.settlement;
  if (!s) notFound();
  if (!loaded.allowed) forbidden("You can't edit this settlement");
  const body = PatchBody.parse(await req.json());

  let convertedCents = s.convertedCents;
  const reconvert = body.unitId == null && (body.amountCents !== s.amountCents || body.currency !== s.currency);
  if (reconvert) {
    if (s.groupId !== null) {
      convertedCents = loaded.groupCurrency
        ? (await convert(body.amountCents, body.currency, loaded.groupCurrency)).cents
        : body.amountCents;
    } else {
      convertedCents = body.amountCents;
    }
  }
  const updated = await updateSettlementForViewer(loaded.user, s, body, convertedCents);
  return NextResponse.json({ ok: true, updatedAt: updated.updatedAt });
});

export const DELETE = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const id = Number((await params).id);
  const parsedVersion = settlementVersionField.expectedUpdatedAt.safeParse(
    req.nextUrl.searchParams.get("expectedUpdatedAt") ?? ""
  );
  const result = await deleteSettlementForViewer(token, id, parsedVersion.success ? parsedVersion.data : "");
  if (!result.existed) notFound();
  if (!result.authorized) forbidden("You can't edit this settlement");
  if (!parsedVersion.success) throw parsedVersion.error;
  if (!result.deleted && result.membersOk && result.stale) badRequest("Settlement changed, refresh and try again");
  if (!result.deleted && result.group_id === null) forbidden("You are not friends with this user");
  if (!result.deleted) badRequest("This settlement involves someone who has left the group");
  return NextResponse.json({ ok: true });
});
