import { sql } from "./db";
import { likeEscape, intParam } from "./api";
import { AuthError } from "./auth";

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

type ViewerSession = {
  id: number | string;
  username: string;
  display_name: string;
  invite_code: string;
};

function viewerSession(row: ViewerSession) {
  return {
    id: Number(row.id),
    username: row.username,
    displayName: row.display_name,
    inviteCode: row.invite_code,
  };
}

const sessionViewer = (token: string) => sql`
  SELECT s.user_id AS id FROM sessions s JOIN users su ON su.id = s.user_id
  WHERE s.token = ${token} AND s.expires_at > now() AND su.deleted_at IS NULL`;

export async function insertGroupMessageForToken(token: string, rawGroupId: string, body: string | null) {
  const parsed = Number(rawGroupId);
  const groupId = Number.isInteger(parsed) ? parsed : -1;
  const [viewers, inserted] = await sql.transaction((tx) => [
    tx`
      SELECT u.id, u.username, u.display_name, u.invite_code, g.id AS group_id,
        EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = g.id AND gm.user_id = u.id
        ) AS is_member
      FROM (${sessionViewer(token)}) v
      JOIN users u ON u.id = v.id
      LEFT JOIN groups g ON g.id = ${groupId}`,
    tx`
      INSERT INTO messages (channel, group_id, sender_id, body)
      SELECT 'group', g.id, u.id, ${body}
      FROM groups g
      CROSS JOIN (${sessionViewer(token)}) v
      JOIN users u ON u.id = v.id
      WHERE g.id = ${groupId}
        AND ${body}::text IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM group_members gm
          WHERE gm.group_id = g.id AND gm.user_id = u.id
        )
      RETURNING id, sender_id, created_at`,
  ]);
  const viewer = viewers[0] as (ViewerSession & { group_id: number | string | null; is_member: boolean }) | undefined;
  if (!viewer) throw new AuthError();
  return {
    viewer: viewerSession(viewer),
    groupId: viewer.group_id === null ? null : Number(viewer.group_id),
    isMember: Boolean(viewer.is_member),
    message: inserted[0]
      ? {
          id: Number(inserted[0].id),
          senderId: Number(inserted[0].sender_id),
          senderName: viewer.display_name,
          body: body as string,
          createdAt: inserted[0].created_at as string,
        }
      : null,
  };
}

export async function insertDirectMessageForToken(token: string, rawFriendId: string, body: string | null) {
  const parsed = Number(rawFriendId);
  const friendId = Number.isInteger(parsed) ? parsed : -1;
  const [viewers, inserted] = await sql.transaction((tx) => [
    tx`
      SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${sessionViewer(token)}) v
      JOIN users u ON u.id = v.id`,
    tx`
      INSERT INTO messages (channel, dm_a, dm_b, sender_id, body)
      SELECT 'dm', LEAST(u.id, ${friendId}::bigint), GREATEST(u.id, ${friendId}::bigint), u.id, ${body}
      FROM (${sessionViewer(token)}) v
      JOIN users u ON u.id = v.id
      WHERE ${friendId}::bigint > 0
        AND ${body}::text IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM friendships f
          WHERE f.user_a = LEAST(u.id, ${friendId}::bigint)
            AND f.user_b = GREATEST(u.id, ${friendId}::bigint)
        )
      RETURNING id, sender_id, created_at`,
  ]);
  const viewer = viewers[0] as ViewerSession | undefined;
  if (!viewer) throw new AuthError();
  return {
    viewer: viewerSession(viewer),
    friendId: Number.isInteger(parsed) ? parsed : null,
    message: inserted[0]
      ? {
          id: Number(inserted[0].id),
          senderId: Number(inserted[0].sender_id),
          senderName: viewer.display_name,
          body: body as string,
          createdAt: inserted[0].created_at as string,
        }
      : null,
  };
}
