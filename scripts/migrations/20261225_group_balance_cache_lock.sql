-- Drop cache FKs so refresh_group_balance_cache never acquires FOR KEY SHARE
-- locks on users or groups while holding advisory lock (174832, group_id).
-- Otherwise PostgreSQL's RI_FKey_check_upd / RI_FKey_check_ins deadlocks
-- against concurrent PATCH /api/me username+display_name updates (FOR UPDATE
-- on users -> advisory lock) or DELETE FROM groups. Cleanup is enforced under
-- the advisory lock by group_balance_cache_members_delete and
-- group_balance_cache_groups_delete.
ALTER TABLE group_member_balance_cache
  DROP CONSTRAINT IF EXISTS group_member_balance_cache_group_id_fkey;
ALTER TABLE group_member_balance_cache
  DROP CONSTRAINT IF EXISTS group_member_balance_cache_user_id_fkey;

CREATE OR REPLACE FUNCTION group_balance_cache_mark_dirty()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  next_gen bigint;
BEGIN
  next_gen := COALESCE(NULLIF(current_setting('splitsies.balance_write_gen', true), '')::bigint, 0) + 1;
  PERFORM set_config('splitsies.balance_write_gen', next_gen::text, true);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION refresh_group_balance_cache(target_group_id bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  write_gen text;
  refreshed text;
  group_marker text;
BEGIN
  -- Multiple AFTER STATEMENT triggers inside one modifying CTE statement see the
  -- same post-statement snapshot once BEFORE triggers have bumped write_gen.
  -- Skip redundant refreshes for a group already refreshed at this write_gen.
  IF pg_trigger_depth() > 0 THEN
    write_gen := NULLIF(current_setting('splitsies.balance_write_gen', true), '');
    IF write_gen IS NOT NULL THEN
      refreshed := COALESCE(current_setting('splitsies.balance_refreshed', true), '');
      group_marker := ',' || target_group_id::text || ',';
      IF left(refreshed, length(write_gen) + 1) = write_gen || ':'
         AND position(group_marker IN refreshed) > 0 THEN
        RETURN;
      END IF;
    END IF;
  END IF;

  -- Dedicated namespace (174832) avoids AB/BA deadlocks with the 1-arg group
  -- lock when users updates acquire row locks before triggering cache refreshes.
  PERFORM pg_advisory_xact_lock(174832, target_group_id::int);

  IF NOT EXISTS (SELECT 1 FROM groups WHERE id = target_group_id) THEN
    DELETE FROM group_member_balance_cache WHERE group_id = target_group_id;
  ELSE
    -- Diff-update existing rows instead of DELETE+INSERT to avoid dead tuples
    -- and PK index churn for members whose net_cents did not change.
    WITH computed AS MATERIALIZED (
      SELECT b.user_id, b.net_cents
      FROM group_balance_rows_compute(target_group_id) b
    ),
    deleted AS (
      DELETE FROM group_member_balance_cache c
      WHERE c.group_id = target_group_id
        AND NOT EXISTS (SELECT 1 FROM computed comp WHERE comp.user_id = c.user_id)
    ),
    updated AS (
      UPDATE group_member_balance_cache c
      SET net_cents = comp.net_cents
      FROM computed comp
      WHERE c.group_id = target_group_id
        AND c.user_id = comp.user_id
        AND c.net_cents IS DISTINCT FROM comp.net_cents
    )
    INSERT INTO group_member_balance_cache (group_id, user_id, net_cents)
    SELECT target_group_id, comp.user_id, comp.net_cents
    FROM computed comp
    WHERE NOT EXISTS (
      SELECT 1 FROM group_member_balance_cache c
      WHERE c.group_id = target_group_id AND c.user_id = comp.user_id
    )
    ON CONFLICT (group_id, user_id) DO UPDATE SET net_cents = EXCLUDED.net_cents;
  END IF;

  IF write_gen IS NOT NULL THEN
    IF left(refreshed, length(write_gen) + 1) = write_gen || ':' THEN
      PERFORM set_config('splitsies.balance_refreshed', refreshed || target_group_id::text || ',', true);
    ELSE
      PERFORM set_config('splitsies.balance_refreshed', write_gen || ':,' || target_group_id::text || ',', true);
    END IF;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expenses_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM new_rows
    WHERE unit_id IS NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expenses_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT affected.group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.unit_id IS NULL
        AND (
          orr.unit_id IS NOT NULL
          OR nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.amount_cents IS DISTINCT FROM orr.amount_cents
          OR nr.converted_cents IS DISTINCT FROM orr.converted_cents
        )
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE orr.unit_id IS NULL
        AND (
          nr.unit_id IS NOT NULL
          OR nr.group_id IS DISTINCT FROM orr.group_id
        )
    ) affected
    ORDER BY affected.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expenses_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    WHERE unit_id IS NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expense_shares_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT e.group_id
    FROM new_rows nr
    JOIN expenses e ON e.id = nr.expense_id
    WHERE e.unit_id IS NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expense_shares_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT e.group_id
    FROM (
      SELECT COALESCE(nr.expense_id, orr.expense_id) AS expense_id
      FROM new_rows nr
      FULL OUTER JOIN old_rows orr
        ON orr.expense_id = nr.expense_id AND orr.user_id = nr.user_id
      WHERE nr.expense_id IS NULL
         OR orr.expense_id IS NULL
         OR nr.share_cents IS DISTINCT FROM orr.share_cents
    ) affected
    JOIN expenses e ON e.id = affected.expense_id
    WHERE e.unit_id IS NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_expense_shares_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT e.group_id
    FROM old_rows orr
    JOIN expenses e ON e.id = orr.expense_id
    WHERE e.unit_id IS NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_settlements_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM new_rows
    WHERE group_id IS NOT NULL AND unit_id IS NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_settlements_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT affected.group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS NOT NULL
        AND nr.unit_id IS NULL
        AND (
          orr.group_id IS DISTINCT FROM nr.group_id
          OR orr.unit_id IS NOT NULL
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.recipient_id IS DISTINCT FROM orr.recipient_id
          OR nr.converted_cents IS DISTINCT FROM orr.converted_cents
        )
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE orr.group_id IS NOT NULL
        AND orr.unit_id IS NULL
        AND (
          nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.unit_id IS NOT NULL
        )
    ) affected
    ORDER BY affected.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_settlements_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    WHERE group_id IS NOT NULL AND unit_id IS NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_obligations_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT nr.group_id
    FROM new_rows nr
    WHERE EXISTS (
      SELECT 1 FROM group_obligation_allocations goa WHERE goa.obligation_id = nr.id
    )
    ORDER BY nr.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_obligations_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT affected.group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS DISTINCT FROM orr.group_id
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS DISTINCT FROM orr.group_id
    ) affected
    ORDER BY affected.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_obligations_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_allocations_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT go.group_id
    FROM new_rows nr
    JOIN group_obligations go ON go.id = nr.obligation_id
    ORDER BY go.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_allocations_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT go.group_id
    FROM (
      SELECT COALESCE(nr.obligation_id, orr.obligation_id) AS obligation_id
      FROM new_rows nr
      FULL OUTER JOIN old_rows orr
        ON orr.obligation_id = nr.obligation_id
       AND orr.side = nr.side
       AND orr.user_id = nr.user_id
      WHERE nr.obligation_id IS NULL
         OR orr.obligation_id IS NULL
         OR nr.share_cents IS DISTINCT FROM orr.share_cents
    ) affected
    JOIN group_obligations go ON go.id = affected.obligation_id
    ORDER BY go.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_allocations_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT go.group_id
    FROM old_rows orr
    JOIN group_obligations go ON go.id = orr.obligation_id
    ORDER BY go.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_members_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM new_rows
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_members_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT affected.group_id
    FROM (
      SELECT COALESCE(nr.group_id, orr.group_id) AS group_id
      FROM new_rows nr
      FULL OUTER JOIN old_rows orr
        ON orr.group_id = nr.group_id AND orr.user_id = nr.user_id
      WHERE nr.group_id IS NULL
         OR orr.group_id IS NULL
    ) affected
    ORDER BY affected.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_members_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_users_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT gm.group_id
    FROM new_rows nr
    JOIN old_rows orr ON orr.id = nr.id
    JOIN group_members gm ON gm.user_id = nr.id
    WHERE nr.display_name IS DISTINCT FROM orr.display_name
    ORDER BY gm.group_id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_groups_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT nr.id
    FROM new_rows nr
    JOIN old_rows orr ON orr.id = nr.id
    WHERE nr.currency IS DISTINCT FROM orr.currency
    ORDER BY nr.id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_balance_cache_groups_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT id
    FROM old_rows
    ORDER BY id
  LOOP
    PERFORM refresh_group_balance_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS group_balance_cache_groups_delete ON groups;
CREATE TRIGGER group_balance_cache_groups_delete
AFTER DELETE ON groups
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_groups_delete();

DROP TRIGGER IF EXISTS group_balance_cache_expenses_dirty ON expenses;
CREATE TRIGGER group_balance_cache_expenses_dirty
BEFORE INSERT OR UPDATE OR DELETE ON expenses
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_dirty ON expense_shares;
CREATE TRIGGER group_balance_cache_expense_shares_dirty
BEFORE INSERT OR UPDATE OR DELETE ON expense_shares
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_settlements_dirty ON settlements;
CREATE TRIGGER group_balance_cache_settlements_dirty
BEFORE INSERT OR UPDATE OR DELETE ON settlements
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_obligations_dirty ON group_obligations;
CREATE TRIGGER group_balance_cache_obligations_dirty
BEFORE INSERT OR UPDATE OR DELETE ON group_obligations
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_allocations_dirty ON group_obligation_allocations;
CREATE TRIGGER group_balance_cache_allocations_dirty
BEFORE INSERT OR UPDATE OR DELETE ON group_obligation_allocations
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_members_dirty ON group_members;
CREATE TRIGGER group_balance_cache_members_dirty
BEFORE INSERT OR UPDATE OR DELETE ON group_members
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_users_dirty ON users;
CREATE TRIGGER group_balance_cache_users_dirty
BEFORE UPDATE OR DELETE ON users
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

DROP TRIGGER IF EXISTS group_balance_cache_groups_dirty ON groups;
CREATE TRIGGER group_balance_cache_groups_dirty
BEFORE UPDATE OR DELETE ON groups
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_mark_dirty();

INSERT INTO schema_migrations (name)
VALUES ('20261225_group_balance_cache_lock')
ON CONFLICT DO NOTHING;
