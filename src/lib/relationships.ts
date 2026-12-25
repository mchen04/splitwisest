import { sql } from "./db";
import { forbidden } from "./api";
import { activityData } from "./activity";
import {
  buildFriendObligations,
  directSettlementsQuery,
  friendGroupObligationsSnapshot,
  friendGroupRowsQuery,
  groupObligationsSnapshot,
  netObligations,
} from "./balances";
import type { FriendObligation } from "./balances";
import { AuthError, markSessionOwner } from "./auth";

export type RelationshipState = "self" | "friend" | "shared-group" | "pending" | "none";
export interface RelationshipCapabilities {
  canChat: boolean;
  canSettleDirectly: boolean;
  canNudge: boolean;
  canRequestFriend: boolean;
  canRemoveFriend: boolean;
}

export function orderedPair(userId: number, otherId: number): [number, number] {
  return otherId < userId ? [otherId, userId] : [userId, otherId];
}

export async function friendshipExists(userId: number, friendId: number): Promise<boolean> {
  const [a, b] = orderedPair(userId, friendId);
  const rows = await sql`SELECT 1 FROM friendships WHERE user_a = ${a} AND user_b = ${b}`;
  return rows.length > 0;
}

export async function requestOrAcceptFriendship({
  actorId,
  actorName,
  friendId,
  friendName,
  requireSharedGroup = false,
}: {
  actorId: number;
  actorName: string;
  friendId: number;
  friendName: string;
  requireSharedGroup?: boolean;
}): Promise<"accepted" | "requested" | "already-friends" | "shared-group-required"> {
  const actionText = `and ${friendName} are now friends`;
  const summary = `${actorName} ${actionText}`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(LEAST(${actorId}::bigint, ${friendId}::bigint)::int, GREATEST(${actorId}::bigint, ${friendId}::bigint)::int)`,
    tx`
    WITH target_user AS (
      SELECT id
      FROM users
      WHERE id = ${friendId} AND deleted_at IS NULL
    ),
    existing_friendship AS (
      SELECT 1
      FROM friendships
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND user_a = LEAST(${actorId}::bigint, ${friendId}::bigint)
        AND user_b = GREATEST(${actorId}::bigint, ${friendId}::bigint)
    ),
    accepted_request AS (
      DELETE FROM friend_requests
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND from_id = ${friendId} AND to_id = ${actorId}
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
      RETURNING from_id, to_id
    ),
    shared_group_ok AS (
      SELECT 1
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND (${requireSharedGroup}::boolean = false
          OR EXISTS (
            SELECT 1
            FROM group_members me
            JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${friendId}
            WHERE me.user_id = ${actorId}
          ))
    ),
    inserted_friendship AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(from_id, to_id), GREATEST(from_id, to_id) FROM accepted_request
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_other_requests AS (
      DELETE FROM friend_requests
      USING accepted_request ar
      WHERE friend_requests.from_id = ar.to_id AND friend_requests.to_id = ar.from_id
      RETURNING 1
    ),
    requested AS (
      INSERT INTO friend_requests (from_id, to_id)
      SELECT ${actorId}, ${friendId}
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
        AND NOT EXISTS (SELECT 1 FROM accepted_request)
        AND EXISTS (SELECT 1 FROM shared_group_ok)
      ON CONFLICT (LEAST(from_id, to_id), GREATEST(from_id, to_id)) DO NOTHING
      RETURNING 1
    ),
    current_request AS (
      SELECT 1 FROM friend_requests
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND LEAST(from_id, to_id) = LEAST(${actorId}::bigint, ${friendId}::bigint)
        AND GREATEST(from_id, to_id) = GREATEST(${actorId}::bigint, ${friendId}::bigint)
    ),
    current_friendship AS (
      SELECT 1
      FROM friendships
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND user_a = LEAST(${actorId}::bigint, ${friendId}::bigint)
        AND user_b = GREATEST(${actorId}::bigint, ${friendId}::bigint)
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${actorId}, 'friend.added', ${summary},
        ${activityData({ visibleUserIds: [String(actorId), String(friendId)] }, actionText)}::jsonb
      FROM inserted_friendship
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM existing_friendship)::int AS already_friends,
      (SELECT count(*) FROM inserted_friendship)::int AS accepted,
      (SELECT count(*) FROM requested)::int AS requested,
      (SELECT count(*) FROM shared_group_ok)::int AS shared_group_ok,
      (SELECT count(*) FROM current_request)::int AS current_request,
      (SELECT count(*) FROM current_friendship)::int AS current_friendship`,
  ]);
  if (Number(rows[0]?.already_friends ?? 0) > 0) return "already-friends";
  if (Number(rows[0]?.accepted ?? 0) > 0) return "accepted";
  if (Number(rows[0]?.current_friendship ?? 0) > 0) return "already-friends";
  if (Number(rows[0]?.requested ?? 0) > 0 || Number(rows[0]?.current_request ?? 0) > 0) return "requested";
  if (Number(rows[0]?.shared_group_ok ?? 0) === 0) return "shared-group-required";
  return "already-friends";
}

export async function acceptFriendRequestWithActivity({
  requestId,
  actorId,
  actorName,
}: {
  requestId: number;
  actorId: number;
  actorName: string;
}): Promise<"accepted" | "missing" | "already-friends"> {
  const actionText = "accepted a friend request";
  const summary = `${actorName} ${actionText}`;
  const [, rows] = await sql.transaction((tx) => [
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${actorId}
    )
      SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
      FROM request_row`,
    tx`
    WITH accepted_request AS (
      DELETE FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${actorId}
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = friend_requests.from_id AND u.deleted_at IS NULL)
      RETURNING from_id, to_id
    ),
    existing_friendship AS (
      SELECT 1
      FROM friendships f
      JOIN accepted_request ar
        ON f.user_a = LEAST(ar.from_id, ar.to_id) AND f.user_b = GREATEST(ar.from_id, ar.to_id)
    ),
    inserted AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(from_id, to_id), GREATEST(from_id, to_id) FROM accepted_request
      WHERE NOT EXISTS (SELECT 1 FROM existing_friendship)
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_other_requests AS (
      DELETE FROM friend_requests
      USING accepted_request ar
      WHERE (friend_requests.from_id = ar.to_id AND friend_requests.to_id = ar.from_id)
      RETURNING 1
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${actorId}, 'friend.added', ${summary},
        jsonb_build_object(
          'actionText', ${actionText}::text,
          'visibleUserIds', jsonb_build_array(ar.from_id::text, ar.to_id::text)
        )
      FROM inserted i
      JOIN accepted_request ar ON LEAST(ar.from_id, ar.to_id) = i.user_a AND GREATEST(ar.from_id, ar.to_id) = i.user_b
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM accepted_request)::int AS accepted,
      (SELECT count(*) FROM existing_friendship)::int AS already_friends,
      (SELECT count(*) FROM inserted)::int AS inserted`,
  ]);
  const accepted = Number(rows[0]?.accepted ?? 0);
  const alreadyFriends = Number(rows[0]?.already_friends ?? 0);
  const inserted = Number(rows[0]?.inserted ?? 0);
  if (accepted === 0) return "missing";
  if (alreadyFriends > 0) return "already-friends";
  return inserted > 0 ? "accepted" : "already-friends";
}

export async function removeFriendshipWithActivity(
  user: { id: number; displayName: string },
  friendId: number,
  retryOnChange = true
): Promise<{
  removed: boolean;
  hasDirectBalance: boolean;
  hasSharedGroupBalance: boolean;
  hasBalance: boolean;
  changed: boolean;
  relationship: "shared-group" | "none";
}> {
  const groupData = await friendGroupObligationsSnapshot(user.id, friendId);
  const obligations = groupData.byFriend.get(friendId) ?? [];
  if (obligations.length > 0) {
    return {
      removed: false,
      hasDirectBalance: false,
      hasSharedGroupBalance: true,
      hasBalance: true,
      changed: false,
      relationship: "shared-group",
    };
  }

  const [a, b] = orderedPair(user.id, friendId);
  const snapshots = JSON.stringify(
    groupData.snapshots.map((snapshot) => ({ group_id: snapshot.groupId, balances: snapshot.balances }))
  );
  const actionText = "removed a friend";
  const summary = `${user.displayName} ${actionText}`;
  const [, , rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${a}::int, ${b}::int)`,
    tx`
    WITH RECURSIVE lock_targets AS MATERIALIZED (
      SELECT group_id, row_number() OVER (ORDER BY group_id) AS lock_order
      FROM jsonb_to_recordset(${snapshots}::jsonb) AS item(group_id bigint, balances jsonb)
    ),
    group_locks(lock_order, group_id, locked) AS (
      SELECT lock_order, group_id, pg_advisory_xact_lock(group_id::int)
      FROM lock_targets WHERE lock_order = 1
      UNION ALL
      SELECT target.lock_order, target.group_id, pg_advisory_xact_lock(target.group_id::int)
      FROM group_locks held
      JOIN lock_targets target ON target.lock_order = held.lock_order + 1
    )
    SELECT count(*) FROM group_locks`,
    tx`
    WITH expected AS (
      SELECT group_id, balances
      FROM jsonb_to_recordset(${snapshots}::jsonb) AS item(group_id bigint, balances jsonb)
    ),
    current_groups AS (
      SELECT me.group_id
      FROM group_members me
      JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${friendId}
      WHERE me.user_id = ${user.id}
    ),
    current_snapshots AS (
      SELECT current_groups.group_id,
        COALESCE(
          (SELECT jsonb_agg(jsonb_build_array(rows.user_id, rows.net_cents) ORDER BY rows.user_id)
           FROM group_balance_rows(current_groups.group_id) rows),
          '[]'::jsonb
        ) AS balances
      FROM current_groups
    ),
    snapshot_ok AS (
      SELECT NOT EXISTS (
        SELECT 1
        FROM expected
        FULL JOIN current_snapshots USING (group_id)
        WHERE expected.group_id IS NULL
          OR current_snapshots.group_id IS NULL
          OR expected.balances <> current_snapshots.balances
      ) AS ok
    ),
    direct_balance AS (
      SELECT currency
      FROM settlements
      WHERE group_id IS NULL
        AND ((payer_id = ${user.id} AND recipient_id = ${friendId})
          OR (payer_id = ${friendId} AND recipient_id = ${user.id}))
      GROUP BY currency
      HAVING SUM(CASE WHEN payer_id = ${user.id} THEN converted_cents ELSE -converted_cents END) <> 0
    ),
    deleted AS (
      DELETE FROM friendships
      WHERE user_a = ${a} AND user_b = ${b}
        AND (SELECT ok FROM snapshot_ok)
        AND NOT EXISTS (SELECT 1 FROM direct_balance)
      RETURNING 1
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${user.id}, 'friend.removed', ${summary},
        ${activityData({ visibleUserIds: [String(user.id), String(friendId)] }, actionText)}::jsonb
      FROM deleted
      RETURNING 1
    )
    SELECT
      (SELECT count(*) FROM deleted)::int AS deleted,
      (SELECT count(*) FROM direct_balance)::int AS direct_balance_count,
      (SELECT ok FROM snapshot_ok) AS snapshot_ok,
      (SELECT count(*) FROM current_groups)::int AS shared_group_count`,
  ]);
  const hasDirectBalance = Number(rows[0]?.direct_balance_count ?? 0) > 0;
  if (!Boolean(rows[0]?.snapshot_ok) && retryOnChange) {
    return removeFriendshipWithActivity(user, friendId, false);
  }
  return {
    removed: Number(rows[0]?.deleted ?? 0) > 0,
    hasDirectBalance,
    hasSharedGroupBalance: false,
    hasBalance: hasDirectBalance,
    changed: !Boolean(rows[0]?.snapshot_ok),
    relationship: Number(rows[0]?.shared_group_count ?? 0) > 0 ? "shared-group" : "none",
  };
}

export async function joinGroupAndFriendMembers(groupId: number, user: { id: number; displayName: string }): Promise<boolean> {
  const summary = `${user.displayName} joined the group`;
  const results = await sql.transaction((tx) => [
    tx`
    WITH RECURSIVE existing_members AS MATERIALIZED (
      SELECT gm.user_id, row_number() OVER (ORDER BY gm.user_id) AS lock_order
      FROM group_members gm
      JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId} AND gm.user_id <> ${user.id} AND u.deleted_at IS NULL
    ),
    pair_locks(lock_order, user_id, locked) AS (
      SELECT lock_order, user_id,
        pg_advisory_xact_lock(LEAST(${user.id}::bigint, user_id)::int, GREATEST(${user.id}::bigint, user_id)::int) AS locked
      FROM existing_members
      WHERE lock_order = 1
      UNION ALL
      SELECT em.lock_order, em.user_id,
        pg_advisory_xact_lock(LEAST(${user.id}::bigint, em.user_id)::int, GREATEST(${user.id}::bigint, em.user_id)::int) AS locked
      FROM pair_locks pl
      JOIN existing_members em ON em.lock_order = pl.lock_order + 1
    )
    SELECT count(*) FROM pair_locks`,
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    WITH RECURSIVE existing_members AS MATERIALIZED (
      SELECT gm.user_id, row_number() OVER (ORDER BY gm.user_id) AS lock_order
      FROM group_members gm
      JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId} AND gm.user_id <> ${user.id} AND u.deleted_at IS NULL
    ),
    pair_locks(lock_order, user_id, locked) AS (
      SELECT lock_order, user_id,
        pg_advisory_xact_lock(LEAST(${user.id}::bigint, user_id)::int, GREATEST(${user.id}::bigint, user_id)::int) AS locked
      FROM existing_members
      WHERE lock_order = 1
      UNION ALL
      SELECT em.lock_order, em.user_id,
        pg_advisory_xact_lock(LEAST(${user.id}::bigint, em.user_id)::int, GREATEST(${user.id}::bigint, em.user_id)::int) AS locked
      FROM pair_locks pl
      JOIN existing_members em ON em.lock_order = pl.lock_order + 1
    )
    SELECT count(*) FROM pair_locks`,
    tx`
    WITH existing_group AS (
      SELECT id
      FROM groups
      WHERE id = ${groupId}
    ),
    existing_members AS (
      SELECT gm.user_id
      FROM group_members gm
      JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ${groupId} AND gm.user_id <> ${user.id} AND u.deleted_at IS NULL
    ),
    added_member AS (
      INSERT INTO group_members (group_id, user_id)
      SELECT id, ${user.id}
      FROM existing_group
      ON CONFLICT DO NOTHING
      RETURNING user_id
    ),
    inserted_friendships AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(${user.id}::bigint, user_id), GREATEST(${user.id}::bigint, user_id)
      FROM existing_members
      WHERE EXISTS (SELECT 1 FROM added_member)
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_requests AS (
      DELETE FROM friend_requests fr
      USING existing_members em
      WHERE EXISTS (SELECT 1 FROM added_member)
        AND ((fr.from_id = ${user.id} AND fr.to_id = em.user_id)
          OR (fr.from_id = em.user_id AND fr.to_id = ${user.id}))
      RETURNING 1
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT ${groupId}, ${user.id}, 'group.joined', ${summary},
        ${activityData({}, "joined the group")}::jsonb
      FROM added_member
      RETURNING 1
    )
    SELECT
      EXISTS (SELECT 1 FROM existing_group) AS group_exists,
      EXISTS (SELECT 1 FROM added_member) AS joined`,
  ]);
  const rows = results[results.length - 1];
  return Boolean(rows[0]?.group_exists);
}
export async function cancelFriendRequest(requestId: number, actorId: number): Promise<boolean> {
  const [, rows] = await sql.transaction((tx) => [
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND from_id = ${actorId}
    )
      SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
      FROM request_row`,
    tx`
    DELETE FROM friend_requests
    WHERE id = ${requestId} AND from_id = ${actorId}
    RETURNING 1`,
  ]);
  return rows.length > 0;
}

export async function declineFriendRequest(requestId: number, actorId: number): Promise<boolean> {
  const [, rows] = await sql.transaction((tx) => [
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${actorId}
    )
      SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
      FROM request_row`,
    tx`
    DELETE FROM friend_requests
    WHERE id = ${requestId} AND to_id = ${actorId}
    RETURNING 1`,
  ]);
  return rows.length > 0;
}

export async function loadRelationship(viewerId: number, personId: number): Promise<{
  relationship: RelationshipState;
  isSelf: boolean;
  isFriend: boolean;
  hasSharedGroup: boolean;
  sharedGroups: { id: number; name: string; currency: string }[];
  hasPendingRequest: boolean;
  request: null | { id: number; direction: "incoming" | "outgoing"; createdAt: string };
  capabilities: (hasBalance: boolean) => RelationshipCapabilities;
}> {
  const isSelf = viewerId === personId;
  const [friendship, sharedGroups, requestRows] = await Promise.all([
    isSelf ? Promise.resolve([{ ok: 1 }]) : friendshipExists(viewerId, personId).then((ok) => ok ? [{ ok: 1 }] : []),
    isSelf ? Promise.resolve([]) : sql`
      SELECT g.id, g.name, g.currency
      FROM group_members me
      JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${personId}
      JOIN groups g ON g.id = me.group_id
      WHERE me.user_id = ${viewerId}
      ORDER BY g.name`,
    isSelf ? Promise.resolve([]) : sql`
      SELECT id, from_id, to_id, created_at
      FROM friend_requests
      WHERE (from_id = ${viewerId} AND to_id = ${personId})
         OR (from_id = ${personId} AND to_id = ${viewerId})
      ORDER BY id DESC LIMIT 1`,
  ]);
  const isFriend = !isSelf && friendship.length > 0;
  const hasSharedGroup = sharedGroups.length > 0;
  const hasPendingRequest = requestRows.length > 0;
  let relationship: RelationshipState = "none";
  if (isSelf) relationship = "self";
  else if (isFriend) relationship = "friend";
  else if (hasSharedGroup) relationship = "shared-group";
  else if (hasPendingRequest) relationship = "pending";
  return {
    relationship,
    isSelf,
    isFriend,
    hasSharedGroup,
    sharedGroups: sharedGroups.map((g) => ({ id: Number(g.id), name: g.name, currency: g.currency })),
    hasPendingRequest,
    request: hasPendingRequest ? {
      id: Number(requestRows[0].id),
      direction: Number(requestRows[0].from_id) === viewerId ? "outgoing" : "incoming",
      createdAt: requestRows[0].created_at,
    } : null,
    capabilities: (hasBalance) => ({
      canChat: isFriend,
      canSettleDirectly: isFriend,
      canNudge: isFriend || hasSharedGroup,
      canRequestFriend: hasSharedGroup && !isFriend && !hasPendingRequest,
      canRemoveFriend: isFriend && !hasBalance,
    }),
  };
}

export async function shareAnyGroup(userId: number, otherId: number): Promise<boolean> {
  const rows = await sql`
    SELECT 1
    FROM group_members me
    JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${otherId}
    WHERE me.user_id = ${userId}
    LIMIT 1`;
  return rows.length > 0;
}

export async function shareGroup(groupId: number, userId: number, otherId: number): Promise<boolean> {
  const rows = await sql`
    SELECT
      (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${userId}) AS me,
      (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${otherId}) AS them`;
  return !!rows[0]?.me && !!rows[0]?.them;
}

export async function canRequestFriendById(userId: number, friendId: number): Promise<boolean> {
  return userId !== friendId && await shareAnyGroup(userId, friendId) && !(await friendshipExists(userId, friendId));
}

export async function canSettleDirectly(userId: number, friendId: number): Promise<boolean> {
  return userId !== friendId && await friendshipExists(userId, friendId);
}

export async function requireFriendship(userId: number, friendId: number): Promise<[number, number]> {
  const [a, b] = orderedPair(userId, friendId);
  if (!(await friendshipExists(userId, friendId))) {
    forbidden("You are not friends with this user");
  }
  return [a, b];
}

export async function removeFriendshipWithSnapshot(
  user: { id: number; displayName: string },
  friendId: number,
  groupData: { snapshots: { groupId: number; balances: [number, number][] }[] },
  retryOnChange = true,
): Promise<{
  removed: boolean;
  hasDirectBalance: boolean;
  hasSharedGroupBalance: boolean;
  hasBalance: boolean;
  changed: boolean;
  relationship: "shared-group" | "none";
}> {
  const [a, b] = orderedPair(user.id, friendId);
  const snapshots = JSON.stringify(
    groupData.snapshots.map((snapshot) => ({ group_id: snapshot.groupId, balances: snapshot.balances }))
  );
  const actionText = "removed a friend";
  const summary = `${user.displayName} ${actionText}`;
  const [, , rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${a}::int, ${b}::int)`,
    tx`
    WITH RECURSIVE lock_targets AS MATERIALIZED (
      SELECT group_id, row_number() OVER (ORDER BY group_id) AS lock_order
      FROM jsonb_to_recordset(${snapshots}::jsonb) AS item(group_id bigint, balances jsonb)
    ),
    group_locks(lock_order, group_id, locked) AS (
      SELECT lock_order, group_id, pg_advisory_xact_lock(group_id::int)
      FROM lock_targets WHERE lock_order = 1
      UNION ALL
      SELECT target.lock_order, target.group_id, pg_advisory_xact_lock(target.group_id::int)
      FROM group_locks held
      JOIN lock_targets target ON target.lock_order = held.lock_order + 1
    )
    SELECT count(*) FROM group_locks`,
    tx`
    WITH expected AS (
      SELECT group_id, balances
      FROM jsonb_to_recordset(${snapshots}::jsonb) AS item(group_id bigint, balances jsonb)
    ),
    current_groups AS (
      SELECT me.group_id
      FROM group_members me
      JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${friendId}
      WHERE me.user_id = ${user.id}
    ),
    current_snapshots AS (
      SELECT current_groups.group_id,
        COALESCE(
          (SELECT jsonb_agg(jsonb_build_array(rows.user_id, rows.net_cents) ORDER BY rows.user_id)
           FROM group_balance_rows(current_groups.group_id) rows),
          '[]'::jsonb
        ) AS balances
      FROM current_groups
    ),
    snapshot_ok AS (
      SELECT NOT EXISTS (
        SELECT 1
        FROM expected
        FULL JOIN current_snapshots USING (group_id)
        WHERE expected.group_id IS NULL
          OR current_snapshots.group_id IS NULL
          OR expected.balances <> current_snapshots.balances
      ) AS ok
    ),
    direct_balance AS (
      SELECT currency
      FROM settlements
      WHERE group_id IS NULL
        AND ((payer_id = ${user.id} AND recipient_id = ${friendId})
          OR (payer_id = ${friendId} AND recipient_id = ${user.id}))
      GROUP BY currency
      HAVING SUM(CASE WHEN payer_id = ${user.id} THEN converted_cents ELSE -converted_cents END) <> 0
    ),
    deleted AS (
      DELETE FROM friendships
      WHERE user_a = ${a} AND user_b = ${b}
        AND (SELECT ok FROM snapshot_ok)
        AND NOT EXISTS (SELECT 1 FROM direct_balance)
      RETURNING 1
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${user.id}, 'friend.removed', ${summary},
        ${activityData({ visibleUserIds: [String(user.id), String(friendId)] }, actionText)}::jsonb
      FROM deleted
      RETURNING 1
    )
    SELECT
      (SELECT count(*) FROM deleted)::int AS deleted,
      (SELECT count(*) FROM direct_balance)::int AS direct_balance_count,
      (SELECT ok FROM snapshot_ok) AS snapshot_ok,
      (SELECT count(*) FROM current_groups)::int AS shared_group_count`,
  ]);
  const hasDirectBalance = Number(rows[0]?.direct_balance_count ?? 0) > 0;
  if (!Boolean(rows[0]?.snapshot_ok) && retryOnChange) {
    return removeFriendshipWithSnapshot(user, friendId, groupData, false);
  }
  return {
    removed: Number(rows[0]?.deleted ?? 0) > 0,
    hasDirectBalance,
    hasSharedGroupBalance: false,
    hasBalance: hasDirectBalance,
    changed: !Boolean(rows[0]?.snapshot_ok),
    relationship: Number(rows[0]?.shared_group_count ?? 0) > 0 ? "shared-group" : "none",
  };
}

export async function requestOrAcceptFriendshipForViewer(
  token: string,
  friendId: number,
  requireSharedGroup: boolean,
): Promise<{
  user: { id: number; displayName: string };
  status: "accepted" | "requested" | "already-friends" | "shared-group-required";
  friendName: string | null;
  self: boolean;
}> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT pg_advisory_xact_lock(LEAST(${viewer}::bigint, ${friendId}::bigint)::int, GREATEST(${viewer}::bigint, ${friendId}::bigint)::int)`,
    tx`
    WITH target_user AS (
      SELECT id, display_name
      FROM users
      WHERE id = ${friendId} AND deleted_at IS NULL
    ),
    existing_friendship AS (
      SELECT 1
      FROM friendships
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND user_a = LEAST(${viewer}::bigint, ${friendId}::bigint)
        AND user_b = GREATEST(${viewer}::bigint, ${friendId}::bigint)
    ),
    accepted_request AS (
      DELETE FROM friend_requests
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND from_id = ${friendId} AND to_id = ${viewer}
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
      RETURNING from_id, to_id
    ),
    shared_group_ok AS (
      SELECT 1
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND (${requireSharedGroup}::boolean = false
          OR (${viewer} <> ${friendId} AND EXISTS (
            SELECT 1
            FROM group_members me
            JOIN group_members them ON them.group_id = me.group_id AND them.user_id = ${friendId}
            WHERE me.user_id = ${viewer}
          )))
    ),
    inserted_friendship AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(from_id, to_id), GREATEST(from_id, to_id) FROM accepted_request
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_other_requests AS (
      DELETE FROM friend_requests
      USING accepted_request ar
      WHERE friend_requests.from_id = ar.to_id AND friend_requests.to_id = ar.from_id
      RETURNING 1
    ),
    requested AS (
      INSERT INTO friend_requests (from_id, to_id)
      SELECT ${viewer}, ${friendId}
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND ${viewer} <> ${friendId}
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
        AND NOT EXISTS (SELECT 1 FROM accepted_request)
        AND EXISTS (SELECT 1 FROM shared_group_ok)
      ON CONFLICT (LEAST(from_id, to_id), GREATEST(from_id, to_id)) DO NOTHING
      RETURNING 1
    ),
    current_request AS (
      SELECT 1 FROM friend_requests
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND LEAST(from_id, to_id) = LEAST(${viewer}::bigint, ${friendId}::bigint)
        AND GREATEST(from_id, to_id) = GREATEST(${viewer}::bigint, ${friendId}::bigint)
    ),
    current_friendship AS (
      SELECT 1
      FROM friendships
      WHERE EXISTS (SELECT 1 FROM target_user)
        AND user_a = LEAST(${viewer}::bigint, ${friendId}::bigint)
        AND user_b = GREATEST(${viewer}::bigint, ${friendId}::bigint)
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${viewer}, 'friend.added',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' and ' ||
          COALESCE((SELECT display_name FROM target_user), 'Someone') || ' are now friends',
        jsonb_build_object('visibleUserIds', jsonb_build_array(${viewer}::text, ${friendId}::text))
      FROM inserted_friendship
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM existing_friendship)::int AS already_friends,
      (SELECT count(*) FROM inserted_friendship)::int AS accepted,
      (SELECT count(*) FROM requested)::int AS requested,
      (SELECT count(*) FROM shared_group_ok)::int AS shared_group_ok,
      (SELECT count(*) FROM current_request)::int AS current_request,
      (SELECT count(*) FROM current_friendship)::int AS current_friendship,
      (SELECT display_name FROM target_user) AS friend_name`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const row = rows[0] ?? {};
  const result = {
    user: { id: Number(user.id), displayName: String(user.display_name) },
    friendName: (row.friend_name as string | null) ?? null,
    self: Number(user.id) === friendId,
  };
  if (Number(row.already_friends ?? 0) > 0) return { ...result, status: "already-friends" };
  if (Number(row.accepted ?? 0) > 0) return { ...result, status: "accepted" };
  if (Number(row.current_friendship ?? 0) > 0) return { ...result, status: "already-friends" };
  if (Number(row.requested ?? 0) > 0 || Number(row.current_request ?? 0) > 0) {
    return { ...result, status: "requested" };
  }
  if (Number(row.shared_group_ok ?? 0) === 0) return { ...result, status: "shared-group-required" };
  return { ...result, status: "already-friends" };
}

export async function removeFriendshipForViewer(
  token: string,
  friendId: number,
): Promise<{
  user: { id: number; displayName: string };
  removed: boolean;
  hasDirectBalance: boolean;
  hasSharedGroupBalance: boolean;
  hasBalance: boolean;
  changed: boolean;
  relationship: "shared-group" | "none";
}> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, groupRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    friendGroupRowsQuery(viewer, friendId, tx),
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const userInfo = { id: Number(user.id), displayName: String(user.display_name) };
  const groupData = groupObligationsSnapshot(groupRows, userInfo.id, friendId);
  const obligations = groupData.byFriend.get(friendId) ?? [];
  if (obligations.length > 0) {
    return {
      user: userInfo,
      removed: false,
      hasDirectBalance: false,
      hasSharedGroupBalance: true,
      hasBalance: true,
      changed: false,
      relationship: "shared-group",
    };
  }
  const result = await removeFriendshipWithSnapshot(userInfo, friendId, groupData);
  return { user: userInfo, ...result };
}

export async function cancelFriendRequestForViewer(
  token: string,
  requestId: number,
): Promise<{ user: { id: number; displayName: string }; removed: boolean }> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND from_id = ${viewer}
    )
    SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
    FROM request_row`,
    tx`DELETE FROM friend_requests WHERE id = ${requestId} AND from_id = ${viewer} RETURNING 1`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  return { user: { id: Number(user.id), displayName: String(user.display_name) }, removed: rows.length > 0 };
}

export async function declineFriendRequestForViewer(
  token: string,
  requestId: number,
): Promise<{ user: { id: number; displayName: string }; removed: boolean }> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${viewer}
    )
    SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
    FROM request_row`,
    tx`DELETE FROM friend_requests WHERE id = ${requestId} AND to_id = ${viewer} RETURNING 1`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  return { user: { id: Number(user.id), displayName: String(user.display_name) }, removed: rows.length > 0 };
}

export interface FriendSummary {
  id: number;
  displayName: string;
  username: string;
  obligations: FriendObligation[];
  netByCurrency: Record<string, number>;
  canRemoveFriend: boolean;
  unreadMessages: number;
}

async function loadFriendSummary(viewerId: number, friendId: number): Promise<FriendSummary | null> {
  const [friends, groupRows, directRows] = await sql.transaction((tx) => [
    tx`
    SELECT u.id, u.display_name, u.username,
      (SELECT COALESCE(MAX(m.id), 0) FROM messages m
        WHERE m.channel = 'dm'
          AND m.sender_id <> ${viewerId}
          AND m.dm_a = LEAST(u.id, ${viewerId})
          AND m.dm_b = GREATEST(u.id, ${viewerId})) AS last_message_id,
      COALESCE((SELECT rs.last_id FROM read_state rs
        WHERE rs.user_id = ${viewerId} AND rs.scope = 'msg:dm:' || u.id), 0) AS read_message_id
    FROM users u WHERE u.id = ${friendId}`,
    friendGroupRowsQuery(viewerId, friendId, tx),
    directSettlementsQuery(viewerId, friendId, tx),
  ], { readOnly: true });
  const row = friends[0];
  if (!row) return null;
  const obligations = buildFriendObligations(groupRows, directRows, viewerId, friendId).get(friendId) ?? [];
  return {
    id: Number(row.id),
    displayName: String(row.display_name),
    username: String(row.username),
    obligations,
    netByCurrency: netObligations(obligations),
    canRemoveFriend: obligations.length === 0,
    unreadMessages: Number(row.last_message_id) > Number(row.read_message_id) ? 1 : 0,
  };
}

export async function acceptFriendRequestForViewer(
  token: string,
  requestId: number,
): Promise<{
  user: { id: number; displayName: string };
  result: "accepted" | "missing" | "already-friends";
  friend: FriendSummary | null;
}> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const actionText = "accepted a friend request";
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`
    WITH request_row AS (
      SELECT from_id, to_id FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${viewer}
    )
      SELECT pg_advisory_xact_lock(LEAST(from_id, to_id)::int, GREATEST(from_id, to_id)::int)
      FROM request_row`,
    tx`
    WITH accepted_request AS (
      DELETE FROM friend_requests
      WHERE id = ${requestId} AND to_id = ${viewer}
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = friend_requests.from_id AND u.deleted_at IS NULL)
      RETURNING from_id, to_id
    ),
    existing_friendship AS (
      SELECT 1
      FROM friendships f
      JOIN accepted_request ar
        ON f.user_a = LEAST(ar.from_id, ar.to_id) AND f.user_b = GREATEST(ar.from_id, ar.to_id)
    ),
    inserted AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(from_id, to_id), GREATEST(from_id, to_id) FROM accepted_request
      WHERE NOT EXISTS (SELECT 1 FROM existing_friendship)
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_other_requests AS (
      DELETE FROM friend_requests
      USING accepted_request ar
      WHERE (friend_requests.from_id = ar.to_id AND friend_requests.to_id = ar.from_id)
      RETURNING 1
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${viewer}, 'friend.added',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' ' || ${actionText},
        jsonb_build_object(
          'actionText', ${actionText}::text,
          'visibleUserIds', jsonb_build_array(ar.from_id::text, ar.to_id::text)
        )
      FROM inserted i
      JOIN accepted_request ar ON LEAST(ar.from_id, ar.to_id) = i.user_a AND GREATEST(ar.from_id, ar.to_id) = i.user_b
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM accepted_request)::int AS accepted,
      (SELECT count(*) FROM existing_friendship)::int AS already_friends,
      (SELECT count(*) FROM inserted)::int AS inserted,
      (SELECT from_id FROM accepted_request) AS friend_id`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const accepted = Number(rows[0]?.accepted ?? 0);
  const alreadyFriends = Number(rows[0]?.already_friends ?? 0);
  const inserted = Number(rows[0]?.inserted ?? 0);
  const result = accepted === 0 ? "missing" : alreadyFriends > 0 ? "already-friends" : inserted > 0 ? "accepted" : "already-friends";
  const friendId = rows[0]?.friend_id === null || rows[0]?.friend_id === undefined ? null : Number(rows[0].friend_id);
  const friend = result === "accepted" && friendId !== null
    ? await loadFriendSummary(Number(user.id), friendId)
    : null;
  return { user: { id: Number(user.id), displayName: String(user.display_name) }, result, friend };
}

export async function requestOrAcceptFriendshipByCode(
  token: string,
  code: string,
): Promise<{
  user: { id: number; displayName: string };
  friendId: number | null;
  friendName: string | null;
  status: "accepted" | "requested" | "already-friends" | "shared-group-required";
}> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const friend = sql`(SELECT id FROM users WHERE invite_code = ${code} AND deleted_at IS NULL)`;
  const friendName = sql`(SELECT display_name FROM users WHERE invite_code = ${code} AND deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT pg_advisory_xact_lock(LEAST(${viewer}::bigint, ${friend}::bigint)::int, GREATEST(${viewer}::bigint, ${friend}::bigint)::int)`,
    tx`
    WITH existing_friendship AS (
      SELECT 1
      FROM friendships
      WHERE ${friend} IS NOT NULL
        AND user_a = LEAST(${viewer}::bigint, ${friend}::bigint) AND user_b = GREATEST(${viewer}::bigint, ${friend}::bigint)
    ),
    accepted_request AS (
      DELETE FROM friend_requests
      WHERE from_id = ${friend} AND to_id = ${viewer}
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
      RETURNING from_id, to_id
    ),
    inserted_friendship AS (
      INSERT INTO friendships (user_a, user_b)
      SELECT LEAST(from_id, to_id), GREATEST(from_id, to_id) FROM accepted_request
      ON CONFLICT DO NOTHING
      RETURNING user_a, user_b
    ),
    deleted_other_requests AS (
      DELETE FROM friend_requests
      USING accepted_request ar
      WHERE friend_requests.from_id = ar.to_id AND friend_requests.to_id = ar.from_id
      RETURNING 1
    ),
    requested AS (
      INSERT INTO friend_requests (from_id, to_id)
      SELECT ${viewer}, ${friend}
      WHERE ${friend} IS NOT NULL
        AND ${viewer} <> ${friend}
        AND NOT EXISTS (SELECT 1 FROM existing_friendship)
        AND NOT EXISTS (SELECT 1 FROM accepted_request)
      ON CONFLICT (LEAST(from_id, to_id), GREATEST(from_id, to_id)) DO NOTHING
      RETURNING 1
    ),
    current_request AS (
      SELECT 1 FROM friend_requests
      WHERE ${friend} IS NOT NULL
        AND LEAST(from_id, to_id) = LEAST(${viewer}::bigint, ${friend}::bigint)
        AND GREATEST(from_id, to_id) = GREATEST(${viewer}::bigint, ${friend}::bigint)
    ),
    current_friendship AS (
      SELECT 1
      FROM friendships
      WHERE ${friend} IS NOT NULL
        AND user_a = LEAST(${viewer}::bigint, ${friend}::bigint) AND user_b = GREATEST(${viewer}::bigint, ${friend}::bigint)
    ),
    cleared_rate_limit AS (
      DELETE FROM auth_rate_limits
      WHERE scope = ${"invite:account"} AND key = ${code.trim().toLowerCase() || "unknown"}
        AND ${friend} IS NOT NULL
    ),
    activity_row AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT null, ${viewer}, 'friend.added',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' and ' || COALESCE(${friendName}, 'Someone') || ' are now friends',
        jsonb_build_object('visibleUserIds', jsonb_build_array(${viewer}::text, ${friend}::text))
      FROM inserted_friendship
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM existing_friendship)::int AS already_friends,
      (SELECT count(*) FROM inserted_friendship)::int AS accepted,
      (SELECT count(*) FROM requested)::int AS requested,
      (SELECT count(*) FROM current_request)::int AS current_request,
      (SELECT count(*) FROM current_friendship)::int AS current_friendship,
      ${friend} AS friend_id,
      ${friendName} AS friend_name`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const row = rows[0] ?? {};
  const result = {
    user: { id: Number(user.id), displayName: String(user.display_name) },
    friendId: row.friend_id === null || row.friend_id === undefined ? null : Number(row.friend_id),
    friendName: (row.friend_name as string | null) ?? null,
  };
  if (Number(row.already_friends ?? 0) > 0) return { ...result, status: "already-friends" };
  if (Number(row.accepted ?? 0) > 0) return { ...result, status: "accepted" };
  if (Number(row.current_friendship ?? 0) > 0) return { ...result, status: "already-friends" };
  if (Number(row.requested ?? 0) > 0 || Number(row.current_request ?? 0) > 0) {
    return { ...result, status: "requested" };
  }
  return { ...result, status: "shared-group-required" };
}
