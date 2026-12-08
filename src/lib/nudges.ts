import type { NeonQueryFunctionInTransaction } from "@neondatabase/serverless";

type SqlExpr = number | ReturnType<typeof import("./db").sql>;

export function nudgeStatements(
  tx: NeonQueryFunctionInTransaction<false, false>,
  fromId: SqlExpr,
  toId: number,
  groupId: number | null,
  note: string,
) {
  if (groupId !== null) {
    return [
      tx`SELECT pg_advisory_xact_lock(${groupId}::int)`,
      tx`
      WITH authorized AS (
        SELECT 1
        WHERE EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${fromId}
        )
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = ${groupId} AND user_id = ${toId}
        )
      ),
      existing AS (
        SELECT id FROM nudges
        WHERE from_id = ${fromId} AND to_id = ${toId} AND seen_at IS NULL
          AND group_id = ${groupId}
      ),
      upd AS (
        UPDATE nudges SET note = ${note}, created_at = now()
        FROM authorized, existing
        WHERE nudges.id = existing.id
        RETURNING nudges.id
      ),
      ins AS (
        INSERT INTO nudges (from_id, to_id, group_id, note)
        SELECT ${fromId}, ${toId}, ${groupId}, ${note}
        FROM authorized
        WHERE NOT EXISTS (SELECT 1 FROM existing)
        RETURNING id
      )
      SELECT id FROM upd
      UNION ALL
      SELECT id FROM ins`,
    ];
  }

  return [
    tx`SELECT pg_advisory_xact_lock(LEAST(${fromId}::bigint, ${toId}::bigint)::int, GREATEST(${fromId}::bigint, ${toId}::bigint)::int)`,
    tx`
    WITH authorized AS (
      SELECT 1
      WHERE EXISTS (
        SELECT 1 FROM friendships
        WHERE user_a = LEAST(${fromId}::bigint, ${toId}::bigint)
          AND user_b = GREATEST(${fromId}::bigint, ${toId}::bigint)
      )
    ),
    existing AS (
      SELECT id FROM nudges
      WHERE from_id = ${fromId} AND to_id = ${toId} AND seen_at IS NULL
        AND group_id IS NULL
    ),
    upd AS (
      UPDATE nudges SET note = ${note}, created_at = now()
      FROM authorized, existing
      WHERE nudges.id = existing.id
      RETURNING nudges.id
    ),
    ins AS (
      INSERT INTO nudges (from_id, to_id, group_id, note)
      SELECT ${fromId}, ${toId}, null, ${note}
      FROM authorized
      WHERE NOT EXISTS (SELECT 1 FROM existing)
      RETURNING id
    )
    SELECT id FROM upd
    UNION ALL
    SELECT id FROM ins`,
  ];
}
