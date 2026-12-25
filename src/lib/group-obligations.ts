import { sql } from "./db";
import type { NeonQueryFunctionInTransaction } from "@neondatabase/serverless";
import { badRequest, notFound, forbidden } from "./api";
import { AuthError, markSessionOwner } from "./auth";
import { loadGroupMemberIds } from "./balances";
import { activityData } from "./activity";
import { computeGroupObligation, groupObligationCreatePayload, SavedGroupObligation, GROUP_BALANCE_RECORD_CONFLICT } from "./group-obligation-math";
import type { GroupObligationCreateInput, GroupObligationInput } from "./group-obligation-schema";

function allocationsJson(input: GroupObligationInput, computed: ReturnType<typeof computeGroupObligation>) {
  return JSON.stringify((["owes", "receives"] as const).flatMap((side) => {
    const raw = new Map(input[side].participants.map((p) => [p.userId, p.value ?? null]));
    return [...computed[side]].map(([userId, cents]) => ({
      side, user_id: userId, share_cents: cents, raw_input: raw.get(userId) ?? null,
    }));
  }));
}

function resolveCreateRequest(row: Record<string, unknown>, payload: string) {
  if (row.request_payload !== payload) badRequest("This create request was already used for different details. Start a new entry");
  if (!row.live) badRequest("This group balance was deleted. Start a new entry");
  return Number(row.id);
}

export async function createGroupObligation(
  groupId: number,
  currency: string,
  user: { id: number; displayName: string },
  input: GroupObligationCreateInput,
  priorRow?: Record<string, unknown> | null,
  memberIds?: Set<number>,
) {
  const payload = groupObligationCreatePayload(input);
  const prior = priorRow === undefined
    ? await sql`
    SELECT r.obligation_id AS id, r.request_payload,
      EXISTS (SELECT 1 FROM group_obligations go WHERE go.id = r.obligation_id AND go.group_id = ${groupId}) AS live
    FROM group_obligation_create_requests r
    WHERE r.group_id = ${groupId} AND r.created_by = ${user.id} AND r.client_request_id = ${input.clientRequestId}::uuid`
    : priorRow ? [priorRow] : [];
  if (prior[0]) return resolveCreateRequest(prior[0], payload);
  if (!input.expectedBalances) badRequest("Group balances changed. Refresh and try again");
  const memberIdsResolved = memberIds ?? await loadGroupMemberIds(groupId);
  const computed = computeGroupObligation(input, memberIdsResolved, currency);
  const expectedBalances = JSON.stringify(input.expectedBalances);
  const actionText = `added group balance "${input.title}"`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
      WITH prior AS (
        SELECT r.obligation_id AS id, r.request_payload,
          EXISTS (SELECT 1 FROM group_obligations go WHERE go.id = r.obligation_id AND go.group_id = ${groupId}) AS live
        FROM group_obligation_create_requests r
        WHERE r.group_id = ${groupId} AND r.created_by = ${user.id} AND r.client_request_id = ${input.clientRequestId}::uuid
      ), allocations AS (
        SELECT x.side, x.user_id, x.share_cents, x.raw_input
        FROM jsonb_to_recordset(${allocationsJson(input, computed)}::jsonb)
          AS x(side text, user_id bigint, share_cents bigint, raw_input numeric)
      ), balance_unchanged AS (
        SELECT ${expectedBalances}::jsonb = COALESCE(
          (SELECT jsonb_agg(jsonb_build_array(b.user_id, b.net_cents) ORDER BY b.user_id)
           FROM group_balance_rows(${groupId}) b), '[]'::jsonb
        ) AS ok
      ), members_ok AS (
        SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM prior) AND (SELECT ok FROM balance_unchanged) AND EXISTS (
          SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${user.id}
        ) AND NOT EXISTS (
          SELECT 1 FROM allocations a WHERE NOT EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = ${groupId} AND gm.user_id = a.user_id
          )
        )
      ), inserted AS (
        INSERT INTO group_obligations (group_id, title, amount_cents, owed_method, receive_method, created_by, client_request_id)
        SELECT ${groupId}, ${input.title}, ${input.amountCents}, ${input.owes.method}, ${input.receives.method}, ${user.id}, ${input.clientRequestId}::uuid
        FROM members_ok RETURNING id
      ), alloc AS (
        INSERT INTO group_obligation_allocations (obligation_id, side, user_id, share_cents, raw_input)
        SELECT inserted.id, a.side, a.user_id, a.share_cents, a.raw_input FROM inserted, allocations a
        RETURNING 1
      ), receipt AS (
        INSERT INTO group_obligation_create_requests (group_id, created_by, client_request_id, request_payload, obligation_id)
        SELECT ${groupId}, ${user.id}, ${input.clientRequestId}::uuid, ${payload}, inserted.id
        FROM inserted RETURNING obligation_id AS id, request_payload
      ), activity_row AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT ${groupId}, ${user.id}, 'group_balance.added', ${user.displayName + " " + actionText},
          jsonb_set(${activityData({}, actionText)}::jsonb, '{groupBalanceId}', to_jsonb(inserted.id))
        FROM inserted RETURNING 1
      ) SELECT id, request_payload, live FROM prior
        UNION ALL SELECT id, request_payload, true AS live FROM receipt`,
  ]);
  if (!rows[0]) badRequest("Group balances changed. Refresh and try again");
  return resolveCreateRequest(rows[0], payload);
}

export async function updateGroupObligation(
  id: number, groupId: number, currency: string, user: { id: number; displayName: string }, input: GroupObligationInput,
  saved: SavedGroupObligation,
  memberIds?: Set<number>,
) {
  if (!input.expectedUpdatedAt || !input.expectedBalances) badRequest("Group balances changed. Refresh and try again");
  const memberIdsResolved = memberIds ?? await loadGroupMemberIds(groupId);
  const computed = computeGroupObligation(input, memberIdsResolved, currency, saved);
  const expectedBalances = JSON.stringify(input.expectedBalances);
  const actionText = `edited group balance "${input.title}"`;
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
      WITH allocations AS (
        SELECT x.side, x.user_id, x.share_cents, x.raw_input
        FROM jsonb_to_recordset(${allocationsJson(input, computed)}::jsonb)
          AS x(side text, user_id bigint, share_cents bigint, raw_input numeric)
      ), balance_unchanged AS (
        SELECT ${expectedBalances}::jsonb = COALESCE(
          (SELECT jsonb_agg(jsonb_build_array(b.user_id, b.net_cents) ORDER BY b.user_id)
           FROM group_balance_rows(${groupId}) b), '[]'::jsonb
        ) AS ok
      ), members_ok AS (
        SELECT 1 WHERE (SELECT ok FROM balance_unchanged) AND EXISTS (
          SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${user.id}
        ) AND NOT EXISTS (
          SELECT 1 FROM allocations a WHERE NOT EXISTS (
            SELECT 1 FROM group_members gm WHERE gm.group_id = ${groupId} AND gm.user_id = a.user_id
          )
        )
      ), updated AS (
        UPDATE group_obligations SET title = ${input.title}, amount_cents = ${input.amountCents},
          owed_method = ${input.owes.method}, receive_method = ${input.receives.method}, updated_at = now()
        FROM members_ok WHERE id = ${id} AND group_id = ${groupId}
          AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${input.expectedUpdatedAt}
        RETURNING id
      ), allocations_changed AS (
        SELECT updated.id
        FROM updated
        WHERE EXISTS (
          SELECT 1
          FROM (
            SELECT a.side, a.user_id, a.share_cents, a.raw_input
            FROM group_obligation_allocations a
            WHERE a.obligation_id = updated.id
          ) cur
          FULL OUTER JOIN allocations x
            ON x.side = cur.side AND x.user_id = cur.user_id
          WHERE cur.user_id IS NULL
             OR x.user_id IS NULL
             OR cur.share_cents IS DISTINCT FROM x.share_cents
             OR cur.raw_input IS DISTINCT FROM x.raw_input
        )
      ), removed AS (
        DELETE FROM group_obligation_allocations a USING allocations_changed ac
        WHERE a.obligation_id = ac.id RETURNING 1
      ), added AS (
        INSERT INTO group_obligation_allocations (obligation_id, side, user_id, share_cents, raw_input)
        SELECT ac.id, a.side, a.user_id, a.share_cents, a.raw_input
        FROM allocations_changed ac CROSS JOIN (SELECT count(*) FROM removed) old_rows CROSS JOIN allocations a RETURNING 1
      ), activity_row AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT ${groupId}, ${user.id}, 'group_balance.edited', ${user.displayName + " " + actionText},
          jsonb_set(${activityData({}, actionText)}::jsonb, '{groupBalanceId}', to_jsonb(updated.id))
        FROM updated RETURNING 1
      ) SELECT id FROM updated`,
  ]);
  if (!rows[0]) {
    const version = await sql`SELECT to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS token
      FROM group_obligations WHERE id = ${id} AND group_id = ${groupId}`;
    if (!version[0] || version[0].token !== input.expectedUpdatedAt) badRequest(GROUP_BALANCE_RECORD_CONFLICT);
    badRequest("Group balances changed. Refresh and try again");
  }
}

export async function deleteGroupObligation(id: number, groupId: number, user: { id: number; displayName: string }, expectedUpdatedAt: string) {
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
      WITH removed AS (
        DELETE FROM group_obligations WHERE id = ${id} AND group_id = ${groupId}
          AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expectedUpdatedAt}
          AND EXISTS (SELECT 1 FROM group_members WHERE group_id = ${groupId} AND user_id = ${user.id})
        RETURNING id, title
      ), activity_row AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT ${groupId}, ${user.id}, 'group_balance.deleted',
          ${user.displayName} || ' deleted group balance "' || removed.title || '"',
          jsonb_build_object('actionText', 'deleted group balance "' || removed.title || '"')
        FROM removed RETURNING 1
      ) SELECT id FROM removed`,
  ]);
  if (!rows[0]) badRequest("Group balance changed, refresh and try again");
}

export async function deleteGroupObligationForViewer(
  token: string,
  id: number,
  expectedUpdatedAt: string,
) {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, rows, , deletedRows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT go.id, go.group_id,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${viewer}) AS is_member
      FROM group_obligations go WHERE go.id = ${Number.isSafeInteger(id) && id > 0 ? id : -1}`,
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM group_obligations WHERE id = ${Number.isSafeInteger(id) && id > 0 ? id : -1}`,
    tx`
      WITH removed AS (
        DELETE FROM group_obligations WHERE id = ${Number.isSafeInteger(id) && id > 0 ? id : -1}
          AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expectedUpdatedAt}
          AND EXISTS (SELECT 1 FROM group_members
            WHERE group_id = (SELECT group_id FROM group_obligations WHERE id = ${Number.isSafeInteger(id) && id > 0 ? id : -1}) AND user_id = ${viewer})
        RETURNING id, title, group_id
      ), activity_row AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT removed.group_id, ${viewer}, 'group_balance.deleted',
          (SELECT display_name FROM users WHERE id = ${viewer}) || ' deleted group balance "' || removed.title || '"',
          jsonb_build_object('actionText', 'deleted group balance "' || removed.title || '"')
        FROM removed RETURNING 1
      ) SELECT (SELECT count(*) FROM removed)::int AS removed`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  const row = rows[0];
  if (!row) notFound("Group balance not found");
  if (!row.is_member) forbidden();
  return { removed: Number(deletedRows?.[0]?.removed ?? 0) > 0 };
}

export function groupObligationQuery(
  id: number,
  userId: ReturnType<typeof sql> | number,
  query: NeonQueryFunctionInTransaction<false, false> = sql,
) {
  return query`
    SELECT go.*, g.currency,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = go.group_id AND gm.user_id = ${userId}) AS is_member,
      to_char(go.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_token,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'side', a.side, 'user_id', a.user_id, 'share_cents', a.share_cents, 'raw_input', a.raw_input
        ) ORDER BY a.user_id)
        FROM group_obligation_allocations a WHERE a.obligation_id = go.id
      ), '[]'::jsonb) AS allocations,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('userId', b.user_id, 'netCents', b.net_cents)
        ORDER BY b.user_id) FROM group_balance_rows(go.group_id) b), '[]'::jsonb) AS balance_snapshot,
      (SELECT COALESCE(MAX(a.id), 0) FROM activity a WHERE a.group_id = go.group_id
        AND a.type IN ('group_balance.added', 'group_balance.edited', 'group_balance.deleted')) AS change_cursor
    FROM group_obligations go JOIN groups g ON g.id = go.group_id WHERE go.id = ${id}`;
}

export function mapGroupObligation(id: number, rows: Record<string, unknown>[]) {
  if (!rows[0]) notFound("Group balance not found");
  const row = rows[0];
  if (!row.is_member) forbidden();
  const allocations = row.allocations as { side: string; user_id: number; share_cents: number; raw_input: number | null }[];
  const side = (name: "owes" | "receives") => ({
    method: row[name === "owes" ? "owed_method" : "receive_method"] as GroupObligationInput["owes"]["method"],
    participants: allocations.filter((a) => a.side === name).map((a) => ({
      userId: Number(a.user_id), shareCents: Number(a.share_cents),
      value: a.raw_input === null ? null : Number(a.raw_input),
    })),
  });
  return {
    id, groupId: Number(row.group_id), title: row.title as string, amountCents: Number(row.amount_cents),
    currency: row.currency as string, updatedAt: row.updated_at_token as string,
    balances: (row.balance_snapshot as { userId: number; netCents: number }[]).map((b) => ({
      userId: Number(b.userId), netCents: Number(b.netCents),
    })),
    changeCursor: Number(row.change_cursor),
    owes: side("owes"), receives: side("receives"),
  };
}

export async function loadGroupObligation(id: number, userId: number) {
  const rows = await groupObligationQuery(id, userId);
  return mapGroupObligation(id, rows);
}
