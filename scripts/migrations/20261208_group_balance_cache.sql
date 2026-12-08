CREATE TABLE IF NOT EXISTS group_member_balance_cache (
  group_id bigint NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  net_cents bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id)
);

CREATE OR REPLACE FUNCTION group_balance_rows_compute(target_group_id bigint)
RETURNS TABLE(user_id bigint, display_name text, net_cents bigint)
LANGUAGE sql
STABLE
AS $$
  WITH members AS (
    SELECT u.id AS user_id, u.display_name
    FROM group_members gm
    JOIN users u ON u.id = gm.user_id
    WHERE gm.group_id = target_group_id
  ),
  grp_exp AS MATERIALIZED (
    SELECT e.id, e.payer_id, e.amount_cents, e.converted_cents, g.currency
    FROM expenses e
    JOIN groups g ON g.id = e.group_id
    WHERE e.group_id = target_group_id AND e.unit_id IS NULL
  ),
  paid AS (
    SELECT user_id, SUM(amount_cents)::bigint AS amount_cents FROM (
      SELECT payer_id AS user_id, converted_cents AS amount_cents
      FROM grp_exp
      UNION ALL
      SELECT goa.user_id, goa.share_cents AS amount_cents
      FROM group_obligation_allocations goa
      JOIN group_obligations go ON go.id = goa.obligation_id
      WHERE go.group_id = target_group_id AND goa.side = 'receives'
    ) paid_rows GROUP BY user_id
  ),
  owed_alloc AS (
    SELECT
      es.user_id,
      es.expense_id,
      div(es.share_cents::numeric * e.converted_cents,
        e.amount_cents::numeric * CASE WHEN e.currency IN ('JPY','KRW') THEN 100 ELSE 1 END) AS floor_units,
      mod(es.share_cents::numeric * e.converted_cents,
        e.amount_cents::numeric * CASE WHEN e.currency IN ('JPY','KRW') THEN 100 ELSE 1 END) AS remainder,
      CASE WHEN e.currency IN ('JPY','KRW') THEN 100 ELSE 1 END AS unit_step,
      e.converted_cents / CASE WHEN e.currency IN ('JPY','KRW') THEN 100 ELSE 1 END AS exp_converted
    FROM grp_exp e
    JOIN expense_shares es ON es.expense_id = e.id
    WHERE e.converted_cents <> e.amount_cents OR e.currency IN ('JPY','KRW')
  ),
  owed_ranked AS (
    SELECT
      oa.user_id,
      oa.floor_units, oa.unit_step,
      oa.exp_converted - sum(oa.floor_units) OVER (PARTITION BY oa.expense_id) AS leftover,
      row_number() OVER (PARTITION BY oa.expense_id ORDER BY oa.remainder DESC, oa.user_id) AS rr
    FROM owed_alloc oa
  ),
  owed AS (
    SELECT user_id, SUM(amount_cents)::bigint AS amount_cents FROM (
      SELECT es.user_id, es.share_cents AS amount_cents
      FROM grp_exp e
      JOIN expense_shares es ON es.expense_id = e.id
      WHERE e.converted_cents = e.amount_cents
        AND e.currency NOT IN ('JPY','KRW')
      UNION ALL
      SELECT user_id,
        ((floor_units + CASE WHEN rr <= leftover THEN 1 ELSE 0 END) * unit_step)::bigint AS amount_cents
      FROM owed_ranked
      UNION ALL
      SELECT goa.user_id, goa.share_cents AS amount_cents
      FROM group_obligation_allocations goa
      JOIN group_obligations go ON go.id = goa.obligation_id
      WHERE go.group_id = target_group_id AND goa.side = 'owes'
    ) owed_rows GROUP BY user_id
  ),
  settled AS (
    SELECT v.user_id, SUM(v.delta)::bigint AS amount_cents
    FROM settlements s
    CROSS JOIN LATERAL (VALUES (s.payer_id, s.converted_cents), (s.recipient_id, -s.converted_cents)) AS v(user_id, delta)
    WHERE s.group_id = target_group_id AND s.unit_id IS NULL
    GROUP BY v.user_id
  ),
  raw_balances AS (
    SELECT m.user_id, m.display_name,
      COALESCE(p.amount_cents, 0) - COALESCE(o.amount_cents, 0) + COALESCE(s.amount_cents, 0) AS net_cents
    FROM members m
    LEFT JOIN paid p ON p.user_id = m.user_id
    LEFT JOIN owed o ON o.user_id = m.user_id
    LEFT JOIN settled s ON s.user_id = m.user_id
  ),
  drift AS (
    SELECT COALESCE(SUM(net_cents), 0)::bigint AS net_cents
    FROM raw_balances
  ),
  ranked_balances AS (
    SELECT rb.*,
      row_number() OVER (ORDER BY ABS(rb.net_cents) DESC, rb.display_name, rb.user_id) AS drift_rank
    FROM raw_balances rb
  )
  SELECT rb.user_id, rb.display_name,
    (rb.net_cents - CASE WHEN rb.drift_rank = 1 THEN (SELECT net_cents FROM drift) ELSE 0 END)::bigint AS net_cents
  FROM ranked_balances rb
  ORDER BY rb.display_name, rb.user_id
$$;

CREATE OR REPLACE FUNCTION refresh_group_balance_cache(target_group_id bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM group_member_balance_cache WHERE group_id = target_group_id;
  IF EXISTS (SELECT 1 FROM groups WHERE id = target_group_id) THEN
    INSERT INTO group_member_balance_cache (group_id, user_id, net_cents)
    SELECT target_group_id, b.user_id, b.net_cents
    FROM group_balance_rows_compute(target_group_id) b;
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM new_rows LOOP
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
    SELECT DISTINCT group_id FROM (
      SELECT group_id FROM new_rows
      UNION ALL
      SELECT group_id FROM old_rows
    ) affected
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM old_rows LOOP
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
      SELECT expense_id FROM new_rows
      UNION ALL
      SELECT expense_id FROM old_rows
    ) affected
    JOIN expenses e ON e.id = affected.expense_id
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM new_rows WHERE group_id IS NOT NULL LOOP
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
    SELECT DISTINCT group_id FROM (
      SELECT group_id FROM new_rows
      UNION ALL
      SELECT group_id FROM old_rows
    ) affected
    WHERE group_id IS NOT NULL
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM old_rows WHERE group_id IS NOT NULL LOOP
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM new_rows LOOP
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
    SELECT DISTINCT group_id FROM (
      SELECT group_id FROM new_rows
      UNION ALL
      SELECT group_id FROM old_rows
    ) affected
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM old_rows LOOP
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
      SELECT obligation_id FROM new_rows
      UNION ALL
      SELECT obligation_id FROM old_rows
    ) affected
    JOIN group_obligations go ON go.id = affected.obligation_id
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM new_rows LOOP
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
    SELECT DISTINCT group_id FROM (
      SELECT group_id FROM new_rows
      UNION ALL
      SELECT group_id FROM old_rows
    ) affected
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
  FOR affected_group_id IN SELECT DISTINCT group_id FROM old_rows LOOP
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

DROP TRIGGER IF EXISTS group_balance_cache_expenses_insert ON expenses;
CREATE TRIGGER group_balance_cache_expenses_insert
AFTER INSERT ON expenses
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expenses_insert();

DROP TRIGGER IF EXISTS group_balance_cache_expenses_update ON expenses;
CREATE TRIGGER group_balance_cache_expenses_update
AFTER UPDATE ON expenses
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expenses_update();

DROP TRIGGER IF EXISTS group_balance_cache_expenses_delete ON expenses;
CREATE TRIGGER group_balance_cache_expenses_delete
AFTER DELETE ON expenses
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expenses_delete();

DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_insert ON expense_shares;
CREATE TRIGGER group_balance_cache_expense_shares_insert
AFTER INSERT ON expense_shares
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expense_shares_insert();

DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_update ON expense_shares;
CREATE TRIGGER group_balance_cache_expense_shares_update
AFTER UPDATE ON expense_shares
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expense_shares_update();

DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_delete ON expense_shares;
CREATE TRIGGER group_balance_cache_expense_shares_delete
AFTER DELETE ON expense_shares
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_expense_shares_delete();

DROP TRIGGER IF EXISTS group_balance_cache_settlements_insert ON settlements;
CREATE TRIGGER group_balance_cache_settlements_insert
AFTER INSERT ON settlements
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_settlements_insert();

DROP TRIGGER IF EXISTS group_balance_cache_settlements_update ON settlements;
CREATE TRIGGER group_balance_cache_settlements_update
AFTER UPDATE ON settlements
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_settlements_update();

DROP TRIGGER IF EXISTS group_balance_cache_settlements_delete ON settlements;
CREATE TRIGGER group_balance_cache_settlements_delete
AFTER DELETE ON settlements
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_settlements_delete();

DROP TRIGGER IF EXISTS group_balance_cache_obligations_insert ON group_obligations;
CREATE TRIGGER group_balance_cache_obligations_insert
AFTER INSERT ON group_obligations
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_obligations_insert();

DROP TRIGGER IF EXISTS group_balance_cache_obligations_update ON group_obligations;
CREATE TRIGGER group_balance_cache_obligations_update
AFTER UPDATE ON group_obligations
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_obligations_update();

DROP TRIGGER IF EXISTS group_balance_cache_obligations_delete ON group_obligations;
CREATE TRIGGER group_balance_cache_obligations_delete
AFTER DELETE ON group_obligations
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_obligations_delete();

DROP TRIGGER IF EXISTS group_balance_cache_allocations_insert ON group_obligation_allocations;
CREATE TRIGGER group_balance_cache_allocations_insert
AFTER INSERT ON group_obligation_allocations
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_allocations_insert();

DROP TRIGGER IF EXISTS group_balance_cache_allocations_update ON group_obligation_allocations;
CREATE TRIGGER group_balance_cache_allocations_update
AFTER UPDATE ON group_obligation_allocations
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_allocations_update();

DROP TRIGGER IF EXISTS group_balance_cache_allocations_delete ON group_obligation_allocations;
CREATE TRIGGER group_balance_cache_allocations_delete
AFTER DELETE ON group_obligation_allocations
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_allocations_delete();

DROP TRIGGER IF EXISTS group_balance_cache_members_insert ON group_members;
CREATE TRIGGER group_balance_cache_members_insert
AFTER INSERT ON group_members
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_members_insert();

DROP TRIGGER IF EXISTS group_balance_cache_members_update ON group_members;
CREATE TRIGGER group_balance_cache_members_update
AFTER UPDATE ON group_members
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_members_update();

DROP TRIGGER IF EXISTS group_balance_cache_members_delete ON group_members;
CREATE TRIGGER group_balance_cache_members_delete
AFTER DELETE ON group_members
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_members_delete();

DROP TRIGGER IF EXISTS group_balance_cache_users_update ON users;
CREATE TRIGGER group_balance_cache_users_update
AFTER UPDATE ON users
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_users_update();

DROP TRIGGER IF EXISTS group_balance_cache_groups_update ON groups;
CREATE TRIGGER group_balance_cache_groups_update
AFTER UPDATE ON groups
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_balance_cache_groups_update();

INSERT INTO group_member_balance_cache (group_id, user_id, net_cents)
SELECT g.id, b.user_id, b.net_cents
FROM groups g
CROSS JOIN LATERAL group_balance_rows_compute(g.id) b
ON CONFLICT (group_id, user_id) DO UPDATE SET net_cents = EXCLUDED.net_cents;

CREATE OR REPLACE FUNCTION group_balance_rows(target_group_id bigint)
RETURNS TABLE(user_id bigint, display_name text, net_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT c.user_id, u.display_name, c.net_cents
  FROM group_member_balance_cache c
  JOIN users u ON u.id = c.user_id
  WHERE c.group_id = target_group_id
  ORDER BY u.display_name, c.user_id
$$;

INSERT INTO schema_migrations (name)
VALUES ('20261208_group_balance_cache')
ON CONFLICT DO NOTHING;
