import { privateHandler, privateJson } from "@/app/api/_lib/private-json";
import { readSession } from "@/app/api/_lib/read-session";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { requireSessionToken } from "@/lib/auth";
import {
  buildFriendObligations,
  directSettlementsQuery,
  friendGroupRowsQuery,
  netObligations,
} from "@/lib/balances";
import { assertAuthRateLimit } from "@/lib/rate-limit";
import {
  removeFriendshipForViewer,
  requestOrAcceptFriendshipByCode,
  requestOrAcceptFriendshipForViewer,
} from "@/lib/relationships";

export const GET = privateHandler(async (req?: NextRequest) => {
  const { user, rows: [rows, incoming, outgoing, groupRows, directRows] } = await readSession((userId) => [
    sql`
    SELECT u.id, u.display_name, u.username,
      (SELECT COALESCE(MAX(m.id), 0) FROM messages m
        WHERE m.channel = 'dm'
          AND m.sender_id <> ${userId}
          AND m.dm_a = LEAST(u.id, ${userId})
          AND m.dm_b = GREATEST(u.id, ${userId})) AS last_message_id,
      COALESCE((SELECT rs.last_id FROM read_state rs
        WHERE rs.user_id = ${userId} AND rs.scope = 'msg:dm:' || u.id), 0) AS read_message_id
    FROM friendships f
    JOIN users u ON u.id = CASE WHEN f.user_a = ${userId} THEN f.user_b ELSE f.user_a END
    WHERE f.user_a = ${userId} OR f.user_b = ${userId}
    ORDER BY u.display_name LIMIT 1000`,
    sql`
    SELECT fr.id, u.id AS user_id, u.display_name, u.username, fr.created_at
    FROM friend_requests fr JOIN users u ON u.id = fr.from_id
    WHERE fr.to_id = ${userId} ORDER BY fr.id DESC LIMIT 500`,
    sql`
    SELECT fr.id, u.id AS user_id, u.display_name, u.username, fr.created_at
    FROM friend_requests fr JOIN users u ON u.id = fr.to_id
    WHERE fr.from_id = ${userId} ORDER BY fr.id DESC LIMIT 500`,
    friendGroupRowsQuery(userId, null),
    directSettlementsQuery(userId, null),
  ]);
  const balances = buildFriendObligations(groupRows, directRows, user.id, null);

  return privateJson(req, {
    friends: rows.map((f) => ({
      id: Number(f.id),
      displayName: f.display_name,
      username: f.username,
      obligations: balances.get(Number(f.id)) ?? [],
      netByCurrency: netObligations(balances.get(Number(f.id)) ?? []),
      canRemoveFriend: (balances.get(Number(f.id))?.length ?? 0) === 0,
      unreadMessages: Number(f.last_message_id) > Number(f.read_message_id) ? 1 : 0,
    })),
    incomingRequests: incoming.map((r) => ({
      id: Number(r.id),
      userId: Number(r.user_id),
      displayName: r.display_name,
      username: r.username,
      createdAt: r.created_at,
    })),
    outgoingRequests: outgoing.map((r) => ({
      id: Number(r.id),
      userId: Number(r.user_id),
      displayName: r.display_name,
      username: r.username,
      createdAt: r.created_at,
    })),
    myInviteCode: user.inviteCode,
  });
});

const Body = z.object({
  code: z.string().trim().optional(),
  userId: z.number().int().positive().optional(),
}).refine((v) => !!v.code || !!v.userId, "Invite code or user is required");

// Adding a friend by code sends a pending request the recipient must accept,
// rather than creating an instant friendship. If the other person already has a
// pending request out to you, this accepts it (mutual intent → friends).
export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const body = Body.safeParse(await req.json().catch(() => null));
  if (!body.success) {
    await requestOrAcceptFriendshipForViewer(token, -1, true);
    throw body.error;
  }
  const { code, userId } = body.data;

  if (userId) {
    const result = await requestOrAcceptFriendshipForViewer(token, userId, true);
    if (result.self || result.status === "already-friends" || result.status === "shared-group-required") {
      badRequest("Use an invite code to add this person");
    }
    if (!result.friendName) badRequest("Use an invite code to add this person");
    return NextResponse.json({ status: result.status, id: userId, displayName: result.friendName });
  }

  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  await assertAuthRateLimit(req, "invite", code!, viewer);
  const result = await requestOrAcceptFriendshipByCode(token, code!);
  if (result.friendId === null || !result.friendName) badRequest("No user found for that invite code");
  if (result.friendId === result.user.id) badRequest("That is your own invite code");
  if (result.status === "already-friends") badRequest("You are already friends");
  if (result.status === "shared-group-required") badRequest("Use an invite code to add this person");
  return NextResponse.json({ status: result.status, id: result.friendId, displayName: result.friendName });
});

const DeleteBody = z.object({ friendId: z.number().int().positive() });

// Remove a friend. Blocked while you still owe each other money (in any shared
// group or via direct settlements) so the relationship can't hide a live debt.
export const DELETE = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = DeleteBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    await removeFriendshipForViewer(token, -1);
    throw parsed.error;
  }
  const { friendId } = parsed.data;

  const result = await removeFriendshipForViewer(token, friendId);
  if (!result.removed && result.hasBalance) {
    badRequest("Settle up with this friend before removing them");
  }
  if (!result.removed && result.changed) {
    badRequest("Balances changed. Try again");
  }
  return NextResponse.json({ ok: true, relationship: result.relationship });
});
