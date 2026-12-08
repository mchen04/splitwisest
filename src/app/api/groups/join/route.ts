import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { sql } from "@/lib/db";
import { handler, badRequest } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { assertAuthRateLimit } from "@/lib/rate-limit";
import { joinGroupAndFriendMembers } from "@/lib/relationships";

const Body = z.object({ code: z.string().trim().min(1, "Invite code is required") });

export const POST = handler(async (req: NextRequest) => {
  const token = await requireSessionToken();
  const parsed = Body.safeParse(await req.json().catch(() => null));
  const code = parsed.success ? parsed.data.code : "";
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  if (parsed.success) await assertAuthRateLimit(req, "invite", code, viewer);
  const accountKey = code.trim().toLowerCase() || "unknown";
  const [users, groups] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT g.id, g.name,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.user_id = ${viewer}) AS is_member
      FROM groups g WHERE g.invite_code = ${code}`,
    tx`DELETE FROM auth_rate_limits
      WHERE scope = ${"invite:account"} AND key = ${accountKey} AND ${parsed.success}::boolean
        AND EXISTS (SELECT 1 FROM groups WHERE invite_code = ${code})`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!parsed.success) throw parsed.error;
  const group = groups[0];
  if (!group) badRequest("No group found for that invite code");
  const groupId = Number(group.id);
  if (group.is_member) return NextResponse.json({ id: groupId, alreadyMember: true });
  if (!(await joinGroupAndFriendMembers(groupId, {
    id: Number(user.id),
    displayName: String(user.display_name),
  }))) badRequest("No group found for that invite code");
  return NextResponse.json({ id: groupId });
});
