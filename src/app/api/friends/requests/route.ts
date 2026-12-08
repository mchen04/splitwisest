import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { handler, badRequest, notFound } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import {
  acceptFriendRequestForViewer,
  cancelFriendRequestForViewer,
  declineFriendRequestForViewer,
} from "@/lib/relationships";

const Body = z.object({
  requestId: z.number().int().positive(),
  action: z.enum(["accept", "decline", "cancel"]),
});

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    await cancelFriendRequestForViewer(token, -1);
    throw parsed.error;
  }
  const { requestId, action } = parsed.data;

  if (action === "cancel") {
    const result = await cancelFriendRequestForViewer(token, requestId);
    if (!result.removed) notFound("Request not found");
    return NextResponse.json({ ok: true });
  }

  if (action === "decline") {
    const result = await declineFriendRequestForViewer(token, requestId);
    if (!result.removed) notFound("Request not found");
    return NextResponse.json({ ok: true });
  }

  const result = await acceptFriendRequestForViewer(token, requestId);
  if (result.result === "missing") notFound("Request not found");
  if (result.result === "already-friends") badRequest("You are already friends");
  return NextResponse.json({ ok: true, friend: result.friend });
});
