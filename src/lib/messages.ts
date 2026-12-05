import { sql } from "./db";
import { orderedPair } from "./relationships";
import { likeEscape, intParam } from "./api";

export function mapMessages(rows: Record<string, unknown>[]) {
  return [...rows]
    .sort((x, y) => Number(x.id) - Number(y.id))
    .map((m) => ({
      id: Number(m.id),
      senderId: Number(m.sender_id),
      senderName: m.display_name as string,
      body: m.body as string,
      createdAt: m.created_at as string,
    }));
}

function messageQueryParams(params: URLSearchParams) {
  return {
    since: Math.max(intParam(params.get("since")) ?? 0, 0),
    before: Math.max(intParam(params.get("before")) ?? 0, 0),
    q: likeEscape(params.get("q")),
  };
}

type SqlExpr = ReturnType<typeof sql> | number;

export function groupMessagesQuery(groupId: SqlExpr, params: URLSearchParams) {
  const { since, before, q } = messageQueryParams(params);
  if (before > 0) {
    return {
      paged: true as const,
      query: sql`
        SELECT * FROM (
          SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
          FROM messages m JOIN users u ON u.id = m.sender_id
          WHERE m.channel = 'group' AND m.group_id = ${groupId} AND m.id < ${before}
          ORDER BY m.id DESC LIMIT 101
        ) sub ORDER BY id ASC`,
    };
  }
  if (since > 0 || q) {
    return {
      paged: false as const,
      query: sql`
        SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
        FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE m.channel = 'group' AND m.group_id = ${groupId} AND m.id > ${since}
          AND (${q}::text IS NULL OR m.body ILIKE '%' || ${q} || '%' ESCAPE '\')
        ORDER BY m.id DESC LIMIT 200`,
    };
  }
  return {
    paged: true as const,
    query: sql`
      SELECT * FROM (
        SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
        FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE m.channel = 'group' AND m.group_id = ${groupId}
        ORDER BY m.id DESC LIMIT 101
      ) sub ORDER BY id ASC`,
  };
}

export function directMessagesQuery(viewerId: SqlExpr, friendId: number, params: URLSearchParams) {
  const { since, before, q } = messageQueryParams(params);
  const dmA = sql`LEAST(${viewerId}, ${friendId}::bigint)`;
  const dmB = sql`GREATEST(${viewerId}, ${friendId}::bigint)`;
  const isFriend = sql`EXISTS (SELECT 1 FROM friendships WHERE user_a = ${dmA} AND user_b = ${dmB})`;
  if (before > 0) {
    return {
      paged: true as const,
      query: sql`
        SELECT * FROM (
          SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
          FROM messages m JOIN users u ON u.id = m.sender_id
          WHERE ${isFriend} AND m.channel = 'dm' AND m.dm_a = ${dmA} AND m.dm_b = ${dmB} AND m.id < ${before}
          ORDER BY m.id DESC LIMIT 101
        ) sub ORDER BY id ASC`,
    };
  }
  if (since > 0 || q) {
    return {
      paged: false as const,
      query: sql`
        SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
        FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE ${isFriend} AND m.channel = 'dm' AND m.dm_a = ${dmA} AND m.dm_b = ${dmB} AND m.id > ${since}
          AND (${q}::text IS NULL OR m.body ILIKE '%' || ${q} || '%' ESCAPE '\')
        ORDER BY m.id DESC LIMIT 200`,
    };
  }
  return {
    paged: true as const,
    query: sql`
      SELECT * FROM (
        SELECT m.id, m.sender_id, m.body, m.created_at, u.display_name
        FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE ${isFriend} AND m.channel = 'dm' AND m.dm_a = ${dmA} AND m.dm_b = ${dmB}
        ORDER BY m.id DESC LIMIT 101
      ) sub ORDER BY id ASC`,
  };
}

export function finishMessagesPage(rows: Record<string, unknown>[], paged: boolean) {
  if (!paged) return { messages: mapMessages(rows) };
  const hasMore = rows.length > 100;
  return { messages: mapMessages(hasMore ? rows.slice(1) : rows), hasMore };
}

export async function loadGroupMessages(groupId: number, params: URLSearchParams) {
  const { paged, query } = groupMessagesQuery(groupId, params);
  return finishMessagesPage(await query, paged);
}

export async function loadDirectMessages(dmA: number, dmB: number, params: URLSearchParams) {
  const { paged, query } = directMessagesQuery(dmA, dmB, params);
  return finishMessagesPage(await query, paged);
}

export async function insertGroupMessage(groupId: number, senderId: number, body: string): Promise<number | null> {
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
    tx`
    INSERT INTO messages (channel, group_id, sender_id, body)
    SELECT 'group', g.id, ${senderId}, ${body}
    FROM groups g
    WHERE g.id = ${groupId}
      AND EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = ${groupId} AND user_id = ${senderId}
      )
    RETURNING id`,
  ]);
  return rows[0] ? Number(rows[0].id) : null;
}

export async function insertDirectMessage(userId: number, friendId: number, body: string): Promise<number | null> {
  const [a, b] = orderedPair(userId, friendId);
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(${a}::int, ${b}::int)`,
    tx`
    INSERT INTO messages (channel, dm_a, dm_b, sender_id, body)
    SELECT 'dm', ${a}, ${b}, ${userId}, ${body}
    WHERE EXISTS (
      SELECT 1 FROM friendships
      WHERE user_a = ${a} AND user_b = ${b}
    )
    RETURNING id`,
  ]);
  return rows[0] ? Number(rows[0].id) : null;
}
