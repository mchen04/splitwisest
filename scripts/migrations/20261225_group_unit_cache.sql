-- Derived custom-unit cache tables intentionally omit foreign keys to groups,
-- group_units, and users. Deleting a group or unit therefore never takes row
-- locks on cache tables before AFTER DELETE triggers acquire the unit cache
-- advisory lock, and refreshes never take FOR KEY SHARE locks on parent rows,
-- preventing AB/BA deadlocks with concurrent writes or deletes.
CREATE TABLE IF NOT EXISTS group_unit_totals_cache (
  group_id bigint NOT NULL,
  unit_id bigint NOT NULL,
  user_id bigint NOT NULL,
  paid_cents bigint NOT NULL DEFAULT 0,
  owed_cents bigint NOT NULL DEFAULT 0,
  settled_out_cents bigint NOT NULL DEFAULT 0,
  settled_in_cents bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, unit_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_unit_directed_cache (
  group_id bigint NOT NULL,
  unit_id bigint NOT NULL,
  debtor_id bigint NOT NULL,
  creditor_id bigint NOT NULL,
  amount_cents bigint NOT NULL,
  PRIMARY KEY (group_id, unit_id, debtor_id, creditor_id)
);

CREATE TABLE IF NOT EXISTS group_unit_viewer_cache (
  group_id bigint NOT NULL,
  user_id bigint NOT NULL,
  unit_id bigint NOT NULL,
  net_cents bigint NOT NULL DEFAULT 0,
  owes_cents bigint NOT NULL DEFAULT 0,
  owed_cents bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, user_id, unit_id)
);

-- former_user_ids holds non-member ids referenced by cached directed rows so
-- group_unit_data() resolves their display names live from users without a
-- racy users UPDATE trigger.
CREATE TABLE IF NOT EXISTS group_unit_data_cache (
  group_id bigint PRIMARY KEY,
  data jsonb NOT NULL,
  former_user_ids bigint[] NOT NULL DEFAULT '{}'
);

CREATE OR REPLACE FUNCTION group_unit_totals_compute(target_group_id bigint)
RETURNS TABLE(unit_id bigint, unit_name text, user_id bigint, display_name text,
  paid_cents bigint, owed_cents bigint, settled_out_cents bigint, settled_in_cents bigint)
LANGUAGE sql
STABLE
AS $$
  WITH unit_exp AS MATERIALIZED (
    SELECT e.id, e.unit_id, e.payer_id, e.amount_cents
    FROM expenses e
    WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL
  ),
  paid AS (
    SELECT e.unit_id, e.payer_id AS user_id, SUM(e.amount_cents)::bigint AS cents
    FROM unit_exp e
    GROUP BY e.unit_id, e.payer_id
  ),
  owed AS (
    SELECT e.unit_id, es.user_id, SUM(es.share_cents)::bigint AS cents
    FROM unit_exp e
    JOIN expense_shares es ON es.expense_id = e.id
    GROUP BY e.unit_id, es.user_id
  ),
  unit_set AS MATERIALIZED (
    SELECT s.unit_id, s.payer_id, s.recipient_id, s.amount_cents
    FROM settlements s
    WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL
  ),
  settled_out AS (
    SELECT s.unit_id, s.payer_id AS user_id, SUM(s.amount_cents)::bigint AS cents
    FROM unit_set s
    GROUP BY s.unit_id, s.payer_id
  ),
  settled_in AS (
    SELECT s.unit_id, s.recipient_id AS user_id, SUM(s.amount_cents)::bigint AS cents
    FROM unit_set s
    GROUP BY s.unit_id, s.recipient_id
  )
  SELECT gu.id, gu.name, gm.user_id, u.display_name,
    COALESCE(p.cents, 0)::bigint, COALESCE(o.cents, 0)::bigint,
    COALESCE(so.cents, 0)::bigint, COALESCE(si.cents, 0)::bigint
  FROM group_units gu
  JOIN group_members gm ON gm.group_id = gu.group_id
  JOIN users u ON u.id = gm.user_id
  LEFT JOIN paid p ON p.unit_id = gu.id AND p.user_id = gm.user_id
  LEFT JOIN owed o ON o.unit_id = gu.id AND o.user_id = gm.user_id
  LEFT JOIN settled_out so ON so.unit_id = gu.id AND so.user_id = gm.user_id
  LEFT JOIN settled_in si ON si.unit_id = gu.id AND si.user_id = gm.user_id
  WHERE gu.group_id = target_group_id
$$;

CREATE OR REPLACE FUNCTION group_unit_directed_core(
  target_group_id bigint, exclude_settlement_id bigint, target_user_id bigint
)
RETURNS TABLE(unit_id bigint, unit_name text, debtor_id bigint, creditor_id bigint, amount_cents bigint)
LANGUAGE plpgsql
STABLE
AS $$
  DECLARE
    obligations jsonb := '{}'::jsonb;
    excess jsonb := '{}'::jsonb;
    rec record;
    k text;
    x bigint;
    take bigint;
  BEGIN
    FOR rec IN
      SELECT e.unit_id, es.user_id AS debtor_id, e.payer_id AS creditor_id, SUM(es.share_cents)::bigint AS cents
      FROM expenses e
      JOIN expense_shares es ON es.expense_id = e.id
      WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL AND es.user_id <> e.payer_id
        AND (target_user_id IS NULL OR es.user_id = target_user_id OR e.payer_id = target_user_id)
      GROUP BY e.unit_id, es.user_id, e.payer_id
    LOOP
      k := rec.unit_id || ':' || rec.debtor_id || ':' || rec.creditor_id;
      obligations := jsonb_set(obligations, ARRAY[k],
        to_jsonb(COALESCE((obligations->>k)::bigint, 0) + rec.cents));
    END LOOP;
    FOR rec IN
      SELECT s.unit_id, s.payer_id, s.recipient_id, s.amount_cents
      FROM settlements s
      WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL
        AND (exclude_settlement_id IS NULL OR s.id <> exclude_settlement_id)
        AND (target_user_id IS NULL OR s.payer_id = target_user_id OR s.recipient_id = target_user_id)
      ORDER BY s.id
    LOOP
      x := rec.amount_cents;
      k := rec.unit_id || ':' || rec.recipient_id || ':' || rec.payer_id;
      take := LEAST(x, COALESCE((excess->>k)::bigint, 0));
      excess := jsonb_set(excess, ARRAY[k], to_jsonb(COALESCE((excess->>k)::bigint, 0) - take));
      x := x - take;
      k := rec.unit_id || ':' || rec.payer_id || ':' || rec.recipient_id;
      take := LEAST(x, COALESCE((obligations->>k)::bigint, 0));
      obligations := jsonb_set(obligations, ARRAY[k], to_jsonb(COALESCE((obligations->>k)::bigint, 0) - take));
      x := x - take;
      IF x > 0 THEN
        excess := jsonb_set(excess, ARRAY[k], to_jsonb(COALESCE((excess->>k)::bigint, 0) + x));
      END IF;
    END LOOP;
    RETURN QUERY
      SELECT gu.id, gu.name, rows.debtor_id, rows.creditor_id, SUM(rows.amount_cents)::bigint
      FROM (
        SELECT split_part(key, ':', 1)::bigint AS unit_id,
          split_part(key, ':', 2)::bigint AS debtor_id,
          split_part(key, ':', 3)::bigint AS creditor_id,
          val::bigint AS amount_cents
        FROM jsonb_each_text(obligations) e(key, val)
        WHERE val::bigint > 0
        UNION ALL
        SELECT split_part(key, ':', 1)::bigint,
          split_part(key, ':', 3)::bigint,
          split_part(key, ':', 2)::bigint,
          val::bigint
        FROM jsonb_each_text(excess) e(key, val)
        WHERE val::bigint > 0
      ) rows
      JOIN group_units gu ON gu.id = rows.unit_id
      GROUP BY gu.id, gu.name, rows.debtor_id, rows.creditor_id
      ORDER BY gu.name, rows.debtor_id, rows.creditor_id;
  END;
$$;

-- Negative first int4 key keeps this 2-arg lock namespace disjoint from
-- positive user-pair 2-arg locks and from 1-arg group locks.
CREATE OR REPLACE FUNCTION refresh_group_unit_cache(target_group_id bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(-1701603173, target_group_id::int);

  DELETE FROM group_unit_data_cache WHERE group_id = target_group_id;
  DELETE FROM group_unit_viewer_cache WHERE group_id = target_group_id;
  DELETE FROM group_unit_directed_cache WHERE group_id = target_group_id;
  DELETE FROM group_unit_totals_cache WHERE group_id = target_group_id;

  IF NOT EXISTS (SELECT 1 FROM groups WHERE id = target_group_id)
     OR NOT EXISTS (SELECT 1 FROM group_units WHERE group_id = target_group_id)
  THEN
    RETURN;
  END IF;

  INSERT INTO group_unit_totals_cache (
    group_id, unit_id, user_id, paid_cents, owed_cents, settled_out_cents, settled_in_cents
  )
  SELECT target_group_id, t.unit_id, t.user_id,
    t.paid_cents, t.owed_cents, t.settled_out_cents, t.settled_in_cents
  FROM group_unit_totals_compute(target_group_id) t;

  INSERT INTO group_unit_directed_cache (
    group_id, unit_id, debtor_id, creditor_id, amount_cents
  )
  SELECT target_group_id, d.unit_id, d.debtor_id, d.creditor_id, SUM(d.amount_cents)::bigint
  FROM group_unit_directed_core(target_group_id, NULL, NULL) d
  GROUP BY d.unit_id, d.debtor_id, d.creditor_id;

  INSERT INTO group_unit_viewer_cache (
    group_id, user_id, unit_id, net_cents, owes_cents, owed_cents
  )
  WITH owes AS (
    SELECT unit_id, debtor_id AS user_id, SUM(amount_cents)::bigint AS cents
    FROM group_unit_directed_cache
    WHERE group_id = target_group_id
    GROUP BY unit_id, debtor_id
  ),
  owed AS (
    SELECT unit_id, creditor_id AS user_id, SUM(amount_cents)::bigint AS cents
    FROM group_unit_directed_cache
    WHERE group_id = target_group_id
    GROUP BY unit_id, creditor_id
  ),
  pairs AS (
    SELECT unit_id, user_id FROM group_unit_totals_cache WHERE group_id = target_group_id
    UNION
    SELECT unit_id, user_id FROM owes
    UNION
    SELECT unit_id, user_id FROM owed
  )
  SELECT
    target_group_id,
    p.user_id,
    p.unit_id,
    COALESCE(t.paid_cents - t.owed_cents + t.settled_out_cents - t.settled_in_cents, 0)::bigint,
    COALESCE(ow.cents, 0)::bigint,
    COALESCE(od.cents, 0)::bigint
  FROM pairs p
  LEFT JOIN group_unit_totals_cache t
    ON t.group_id = target_group_id AND t.unit_id = p.unit_id AND t.user_id = p.user_id
  LEFT JOIN owes ow ON ow.unit_id = p.unit_id AND ow.user_id = p.user_id
  LEFT JOIN owed od ON od.unit_id = p.unit_id AND od.user_id = p.user_id;

  INSERT INTO group_unit_data_cache (group_id, data, former_user_ids)
  SELECT
    target_group_id,
    jsonb_build_object(
      'units', (
        SELECT jsonb_agg(jsonb_build_object('id', gu.id, 'name', gu.name) ORDER BY gu.name, gu.id)
        FROM group_units gu WHERE gu.group_id = target_group_id
      ),
      'totals', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'unitId', t.unit_id, 'userId', t.user_id,
          'paidCents', t.paid_cents, 'owedCents', t.owed_cents,
          'settledOutCents', t.settled_out_cents, 'settledInCents', t.settled_in_cents)
          ORDER BY t.unit_id, t.user_id), '[]'::jsonb)
        FROM group_unit_totals_cache t WHERE t.group_id = target_group_id
      ),
      'directed', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
          'unitId', d.unit_id, 'debtorId', d.debtor_id,
          'creditorId', d.creditor_id, 'amountCents', d.amount_cents)
          ORDER BY d.unit_id, d.debtor_id, d.creditor_id), '[]'::jsonb)
        FROM group_unit_directed_cache d WHERE d.group_id = target_group_id
      ),
      'people', '[]'::jsonb
    ),
    COALESCE((
      SELECT array_agg(involved.user_id ORDER BY involved.user_id)
      FROM (
        SELECT t.user_id FROM group_unit_totals_cache t WHERE t.group_id = target_group_id
        UNION
        SELECT d.debtor_id FROM group_unit_directed_cache d WHERE d.group_id = target_group_id
        UNION
        SELECT d.creditor_id FROM group_unit_directed_cache d WHERE d.group_id = target_group_id
      ) involved
      WHERE NOT EXISTS (
        SELECT 1 FROM group_members gm
        WHERE gm.group_id = target_group_id AND gm.user_id = involved.user_id
      )
    ), '{}'::bigint[]);
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expenses_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM new_rows
    WHERE unit_id IS NOT NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expenses_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.unit_id IS NOT NULL
        AND (
          nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.unit_id IS DISTINCT FROM orr.unit_id
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.amount_cents IS DISTINCT FROM orr.amount_cents
        )
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE orr.unit_id IS NOT NULL
        AND (
          nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.unit_id IS DISTINCT FROM orr.unit_id
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.amount_cents IS DISTINCT FROM orr.amount_cents
        )
    ) affected
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expenses_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    WHERE unit_id IS NOT NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expense_shares_insert()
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
    WHERE e.unit_id IS NOT NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expense_shares_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT e.group_id
    FROM (
      SELECT nr.expense_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.expense_id = nr.expense_id AND orr.user_id = nr.user_id
      WHERE nr.share_cents IS DISTINCT FROM orr.share_cents
      UNION ALL
      SELECT nr.expense_id
      FROM new_rows nr
      WHERE NOT EXISTS (
        SELECT 1 FROM old_rows orr
        WHERE orr.expense_id = nr.expense_id AND orr.user_id = nr.user_id
      )
      UNION ALL
      SELECT orr.expense_id
      FROM old_rows orr
      WHERE NOT EXISTS (
        SELECT 1 FROM new_rows nr
        WHERE nr.expense_id = orr.expense_id AND nr.user_id = orr.user_id
      )
    ) affected
    JOIN expenses e ON e.id = affected.expense_id
    WHERE e.unit_id IS NOT NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_expense_shares_delete()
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
    WHERE e.unit_id IS NOT NULL
    ORDER BY e.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_settlements_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM new_rows
    WHERE group_id IS NOT NULL AND unit_id IS NOT NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_settlements_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS NOT NULL
        AND nr.unit_id IS NOT NULL
        AND (
          nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.unit_id IS DISTINCT FROM orr.unit_id
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.recipient_id IS DISTINCT FROM orr.recipient_id
          OR nr.amount_cents IS DISTINCT FROM orr.amount_cents
        )
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE orr.group_id IS NOT NULL
        AND orr.unit_id IS NOT NULL
        AND (
          nr.group_id IS DISTINCT FROM orr.group_id
          OR nr.unit_id IS DISTINCT FROM orr.unit_id
          OR nr.payer_id IS DISTINCT FROM orr.payer_id
          OR nr.recipient_id IS DISTINCT FROM orr.recipient_id
          OR nr.amount_cents IS DISTINCT FROM orr.amount_cents
        )
    ) affected
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_settlements_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM old_rows
    WHERE group_id IS NOT NULL AND unit_id IS NOT NULL
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_units_insert()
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
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_units_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT group_id
    FROM (
      SELECT nr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS DISTINCT FROM orr.group_id
         OR nr.name IS DISTINCT FROM orr.name
      UNION ALL
      SELECT orr.group_id
      FROM new_rows nr
      JOIN old_rows orr ON orr.id = nr.id
      WHERE nr.group_id IS DISTINCT FROM orr.group_id
    ) affected
    ORDER BY group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_units_delete()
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
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_members_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT nr.group_id
    FROM new_rows nr
    WHERE EXISTS (SELECT 1 FROM group_units gu WHERE gu.group_id = nr.group_id)
    ORDER BY nr.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_members_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT affected.group_id
    FROM (
      SELECT group_id FROM new_rows
      UNION ALL
      SELECT group_id FROM old_rows
    ) affected
    WHERE EXISTS (SELECT 1 FROM group_units gu WHERE gu.group_id = affected.group_id)
    ORDER BY affected.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_members_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT orr.group_id
    FROM old_rows orr
    WHERE EXISTS (SELECT 1 FROM group_units gu WHERE gu.group_id = orr.group_id)
    ORDER BY orr.group_id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION group_unit_cache_groups_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  affected_group_id bigint;
BEGIN
  FOR affected_group_id IN
    SELECT DISTINCT orr.id
    FROM old_rows orr
    WHERE EXISTS (SELECT 1 FROM group_unit_data_cache c WHERE c.group_id = orr.id)
       OR EXISTS (SELECT 1 FROM group_unit_totals_cache t WHERE t.group_id = orr.id)
       OR EXISTS (SELECT 1 FROM group_unit_directed_cache d WHERE d.group_id = orr.id)
       OR EXISTS (SELECT 1 FROM group_unit_viewer_cache v WHERE v.group_id = orr.id)
    ORDER BY orr.id
  LOOP
    PERFORM refresh_group_unit_cache(affected_group_id);
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS group_unit_cache_expenses_insert ON expenses;
CREATE TRIGGER group_unit_cache_expenses_insert
AFTER INSERT ON expenses
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expenses_insert();

DROP TRIGGER IF EXISTS group_unit_cache_expenses_update ON expenses;
CREATE TRIGGER group_unit_cache_expenses_update
AFTER UPDATE ON expenses
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expenses_update();

DROP TRIGGER IF EXISTS group_unit_cache_expenses_delete ON expenses;
CREATE TRIGGER group_unit_cache_expenses_delete
AFTER DELETE ON expenses
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expenses_delete();

DROP TRIGGER IF EXISTS group_unit_cache_expense_shares_insert ON expense_shares;
CREATE TRIGGER group_unit_cache_expense_shares_insert
AFTER INSERT ON expense_shares
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expense_shares_insert();

DROP TRIGGER IF EXISTS group_unit_cache_expense_shares_update ON expense_shares;
CREATE TRIGGER group_unit_cache_expense_shares_update
AFTER UPDATE ON expense_shares
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expense_shares_update();

DROP TRIGGER IF EXISTS group_unit_cache_expense_shares_delete ON expense_shares;
CREATE TRIGGER group_unit_cache_expense_shares_delete
AFTER DELETE ON expense_shares
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_expense_shares_delete();

DROP TRIGGER IF EXISTS group_unit_cache_settlements_insert ON settlements;
CREATE TRIGGER group_unit_cache_settlements_insert
AFTER INSERT ON settlements
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_settlements_insert();

DROP TRIGGER IF EXISTS group_unit_cache_settlements_update ON settlements;
CREATE TRIGGER group_unit_cache_settlements_update
AFTER UPDATE ON settlements
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_settlements_update();

DROP TRIGGER IF EXISTS group_unit_cache_settlements_delete ON settlements;
CREATE TRIGGER group_unit_cache_settlements_delete
AFTER DELETE ON settlements
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_settlements_delete();

DROP TRIGGER IF EXISTS group_unit_cache_units_insert ON group_units;
CREATE TRIGGER group_unit_cache_units_insert
AFTER INSERT ON group_units
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_units_insert();

DROP TRIGGER IF EXISTS group_unit_cache_units_update ON group_units;
CREATE TRIGGER group_unit_cache_units_update
AFTER UPDATE ON group_units
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_units_update();

DROP TRIGGER IF EXISTS group_unit_cache_units_delete ON group_units;
CREATE TRIGGER group_unit_cache_units_delete
AFTER DELETE ON group_units
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_units_delete();

DROP TRIGGER IF EXISTS group_unit_cache_members_insert ON group_members;
CREATE TRIGGER group_unit_cache_members_insert
AFTER INSERT ON group_members
REFERENCING NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_members_insert();

DROP TRIGGER IF EXISTS group_unit_cache_members_update ON group_members;
CREATE TRIGGER group_unit_cache_members_update
AFTER UPDATE ON group_members
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_members_update();

DROP TRIGGER IF EXISTS group_unit_cache_members_delete ON group_members;
CREATE TRIGGER group_unit_cache_members_delete
AFTER DELETE ON group_members
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_members_delete();

DROP TRIGGER IF EXISTS group_unit_cache_groups_delete ON groups;
CREATE TRIGGER group_unit_cache_groups_delete
AFTER DELETE ON groups
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION group_unit_cache_groups_delete();

INSERT INTO group_unit_totals_cache (
  group_id, unit_id, user_id, paid_cents, owed_cents, settled_out_cents, settled_in_cents
)
SELECT g.id, t.unit_id, t.user_id, t.paid_cents, t.owed_cents, t.settled_out_cents, t.settled_in_cents
FROM (SELECT DISTINCT group_id AS id FROM group_units) g
CROSS JOIN LATERAL group_unit_totals_compute(g.id) t
ON CONFLICT (group_id, unit_id, user_id) DO UPDATE SET
  paid_cents = EXCLUDED.paid_cents,
  owed_cents = EXCLUDED.owed_cents,
  settled_out_cents = EXCLUDED.settled_out_cents,
  settled_in_cents = EXCLUDED.settled_in_cents;

INSERT INTO group_unit_directed_cache (
  group_id, unit_id, debtor_id, creditor_id, amount_cents
)
SELECT g.id, d.unit_id, d.debtor_id, d.creditor_id, SUM(d.amount_cents)::bigint
FROM (SELECT DISTINCT group_id AS id FROM group_units) g
CROSS JOIN LATERAL group_unit_directed_core(g.id, NULL, NULL) d
GROUP BY g.id, d.unit_id, d.debtor_id, d.creditor_id
ON CONFLICT (group_id, unit_id, debtor_id, creditor_id) DO UPDATE SET
  amount_cents = EXCLUDED.amount_cents;

INSERT INTO group_unit_viewer_cache (
  group_id, user_id, unit_id, net_cents, owes_cents, owed_cents
)
WITH owes AS (
  SELECT group_id, unit_id, debtor_id AS user_id, SUM(amount_cents)::bigint AS cents
  FROM group_unit_directed_cache
  GROUP BY group_id, unit_id, debtor_id
),
owed AS (
  SELECT group_id, unit_id, creditor_id AS user_id, SUM(amount_cents)::bigint AS cents
  FROM group_unit_directed_cache
  GROUP BY group_id, unit_id, creditor_id
),
pairs AS (
  SELECT group_id, unit_id, user_id FROM group_unit_totals_cache
  UNION
  SELECT group_id, unit_id, user_id FROM owes
  UNION
  SELECT group_id, unit_id, user_id FROM owed
)
SELECT
  p.group_id,
  p.user_id,
  p.unit_id,
  COALESCE(t.paid_cents - t.owed_cents + t.settled_out_cents - t.settled_in_cents, 0)::bigint,
  COALESCE(ow.cents, 0)::bigint,
  COALESCE(od.cents, 0)::bigint
FROM pairs p
LEFT JOIN group_unit_totals_cache t
  ON t.group_id = p.group_id AND t.unit_id = p.unit_id AND t.user_id = p.user_id
LEFT JOIN owes ow ON ow.group_id = p.group_id AND ow.unit_id = p.unit_id AND ow.user_id = p.user_id
LEFT JOIN owed od ON od.group_id = p.group_id AND od.unit_id = p.unit_id AND od.user_id = p.user_id
ON CONFLICT (group_id, user_id, unit_id) DO UPDATE SET
  net_cents = EXCLUDED.net_cents,
  owes_cents = EXCLUDED.owes_cents,
  owed_cents = EXCLUDED.owed_cents;

INSERT INTO group_unit_data_cache (group_id, data, former_user_ids)
SELECT
  g.id,
  jsonb_build_object(
    'units', (
      SELECT jsonb_agg(jsonb_build_object('id', gu.id, 'name', gu.name) ORDER BY gu.name, gu.id)
      FROM group_units gu WHERE gu.group_id = g.id
    ),
    'totals', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'unitId', t.unit_id, 'userId', t.user_id,
        'paidCents', t.paid_cents, 'owedCents', t.owed_cents,
        'settledOutCents', t.settled_out_cents, 'settledInCents', t.settled_in_cents)
        ORDER BY t.unit_id, t.user_id), '[]'::jsonb)
      FROM group_unit_totals_cache t WHERE t.group_id = g.id
    ),
    'directed', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'unitId', d.unit_id, 'debtorId', d.debtor_id,
        'creditorId', d.creditor_id, 'amountCents', d.amount_cents)
        ORDER BY d.unit_id, d.debtor_id, d.creditor_id), '[]'::jsonb)
      FROM group_unit_directed_cache d WHERE d.group_id = g.id
    ),
    'people', '[]'::jsonb
  ),
  COALESCE((
    SELECT array_agg(involved.user_id ORDER BY involved.user_id)
    FROM (
      SELECT t.user_id FROM group_unit_totals_cache t WHERE t.group_id = g.id
      UNION
      SELECT d.debtor_id FROM group_unit_directed_cache d WHERE d.group_id = g.id
      UNION
      SELECT d.creditor_id FROM group_unit_directed_cache d WHERE d.group_id = g.id
    ) involved
    WHERE NOT EXISTS (
      SELECT 1 FROM group_members gm
      WHERE gm.group_id = g.id AND gm.user_id = involved.user_id
    )
  ), '{}'::bigint[])
FROM (SELECT DISTINCT group_id AS id FROM group_units) g
ON CONFLICT (group_id) DO UPDATE SET
  data = EXCLUDED.data,
  former_user_ids = EXCLUDED.former_user_ids;

CREATE OR REPLACE FUNCTION group_unit_totals(target_group_id bigint)
RETURNS TABLE(unit_id bigint, unit_name text, user_id bigint, display_name text,
  paid_cents bigint, owed_cents bigint, settled_out_cents bigint, settled_in_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT c.unit_id, gu.name, c.user_id, u.display_name,
    c.paid_cents, c.owed_cents, c.settled_out_cents, c.settled_in_cents
  FROM group_unit_totals_cache c
  JOIN group_units gu ON gu.id = c.unit_id
  JOIN users u ON u.id = c.user_id
  WHERE c.group_id = target_group_id
$$;

CREATE OR REPLACE FUNCTION group_unit_totals_for_viewer(target_group_id bigint, target_user_id bigint)
RETURNS TABLE(unit_id bigint, unit_name text, user_id bigint, display_name text,
  paid_cents bigint, owed_cents bigint, settled_out_cents bigint, settled_in_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT c.unit_id, gu.name, c.user_id, u.display_name,
    c.paid_cents, c.owed_cents, c.settled_out_cents, c.settled_in_cents
  FROM group_unit_totals_cache c
  JOIN group_units gu ON gu.id = c.unit_id
  JOIN users u ON u.id = c.user_id
  WHERE c.group_id = target_group_id AND c.user_id = target_user_id
$$;

CREATE OR REPLACE FUNCTION group_unit_directed(target_group_id bigint, exclude_settlement_id bigint DEFAULT NULL)
RETURNS TABLE(unit_id bigint, unit_name text, debtor_id bigint, creditor_id bigint, amount_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT c.unit_id, gu.name AS unit_name, c.debtor_id, c.creditor_id, c.amount_cents
  FROM group_unit_directed_cache c
  JOIN group_units gu ON gu.id = c.unit_id
  WHERE exclude_settlement_id IS NULL
    AND c.group_id = target_group_id
  UNION ALL
  SELECT d.unit_id, d.unit_name, d.debtor_id, d.creditor_id, d.amount_cents
  FROM group_unit_directed_core(target_group_id, exclude_settlement_id, NULL) d
  WHERE exclude_settlement_id IS NOT NULL
  ORDER BY unit_name, debtor_id, creditor_id
$$;

CREATE OR REPLACE FUNCTION group_unit_directed_for_viewer(
  target_group_id bigint, target_user_id bigint, exclude_settlement_id bigint DEFAULT NULL
)
RETURNS TABLE(unit_id bigint, unit_name text, debtor_id bigint, creditor_id bigint, amount_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT c.unit_id, gu.name AS unit_name, c.debtor_id, c.creditor_id, c.amount_cents
  FROM group_unit_directed_cache c
  JOIN group_units gu ON gu.id = c.unit_id
  WHERE exclude_settlement_id IS NULL
    AND c.group_id = target_group_id
    AND (c.debtor_id = target_user_id OR c.creditor_id = target_user_id)
  UNION ALL
  SELECT d.unit_id, d.unit_name, d.debtor_id, d.creditor_id, d.amount_cents
  FROM group_unit_directed_core(target_group_id, exclude_settlement_id, target_user_id) d
  WHERE exclude_settlement_id IS NOT NULL
  ORDER BY unit_name, debtor_id, creditor_id
$$;

CREATE OR REPLACE FUNCTION unit_directed_obligation(
  target_group_id bigint, target_unit_id bigint, target_debtor_id bigint, target_creditor_id bigint,
  exclude_settlement_id bigint DEFAULT NULL
)
RETURNS bigint
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN exclude_settlement_id IS NULL THEN
      COALESCE((
        SELECT c.amount_cents
        FROM group_unit_directed_cache c
        WHERE c.group_id = target_group_id
          AND c.unit_id = target_unit_id
          AND c.debtor_id = target_debtor_id
          AND c.creditor_id = target_creditor_id
      ), 0)::bigint
    ELSE
      COALESCE((
        SELECT SUM(d.amount_cents)
        FROM group_unit_directed_core(target_group_id, exclude_settlement_id, target_debtor_id) d
        WHERE d.unit_id = target_unit_id
          AND d.debtor_id = target_debtor_id
          AND d.creditor_id = target_creditor_id
      ), 0)::bigint
  END
$$;

CREATE OR REPLACE FUNCTION group_unit_viewer_rows(target_group_id bigint, target_user_id bigint)
RETURNS TABLE(unit_id bigint, unit_name text, reconcile boolean, net_cents bigint, owes_cents bigint, owed_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT gu.id, gu.name, g.auto_reconcile_units,
    COALESCE(v.net_cents, 0)::bigint,
    COALESCE(v.owes_cents, 0)::bigint,
    COALESCE(v.owed_cents, 0)::bigint
  FROM group_units gu
  JOIN groups g ON g.id = gu.group_id
  LEFT JOIN group_unit_viewer_cache v
    ON v.group_id = gu.group_id
   AND v.user_id = target_user_id
   AND v.unit_id = gu.id
  WHERE gu.group_id = target_group_id
  ORDER BY gu.name, gu.id
$$;

CREATE OR REPLACE FUNCTION group_unit_data(target_group_id bigint)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN cardinality(c.former_user_ids) = 0 THEN c.data
    ELSE jsonb_set(
      c.data,
      '{people}',
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'userId', u.id, 'displayName', u.display_name) ORDER BY u.id)
        FROM users u
        WHERE u.id = ANY(c.former_user_ids)
      ), '[]'::jsonb)
    )
  END
  FROM group_unit_data_cache c
  WHERE c.group_id = target_group_id
$$;

CREATE OR REPLACE FUNCTION group_unit_viewer_json(target_group_id bigint, target_user_id bigint)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'unitId', u.unit_id, 'name', u.unit_name, 'reconcile', u.reconcile,
      'netCents', u.net_cents, 'owesCents', u.owes_cents, 'owedCents', u.owed_cents)
      ORDER BY u.unit_name, u.unit_id)
    FROM group_unit_viewer_rows(target_group_id, target_user_id) u
  ), '[]'::jsonb)
$$;

CREATE OR REPLACE FUNCTION group_unit_member_unsettled(target_group_id bigint, target_user_id bigint)
RETURNS TABLE(unit_id bigint, unit_name text, reconcile boolean, net_cents bigint, owes_cents bigint, owed_cents bigint)
LANGUAGE sql
STABLE
AS $$
  SELECT v.unit_id, v.unit_name, v.reconcile, v.net_cents, v.owes_cents, v.owed_cents
  FROM group_unit_viewer_rows(target_group_id, target_user_id) v
  WHERE (v.reconcile AND v.net_cents <> 0)
     OR (NOT v.reconcile AND (v.owes_cents <> 0 OR v.owed_cents <> 0))
  ORDER BY v.unit_name, v.unit_id
$$;

INSERT INTO schema_migrations (name)
VALUES ('20261225_group_unit_cache')
ON CONFLICT DO NOTHING;
