import { sql } from "../src/lib/db";
import { randomBytes } from "crypto";

function isUniqueViolation(err: unknown) {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "23505";
}

// One-time data-fixup migrations are gated through this ledger so the destructive
// UPDATE/DELETE blocks (username dedupe, category dedupe, friend-request dedupe,
// anchor-day backfill) run exactly once instead of re-scanning the full tables —
// and locking out live writes — on every deploy. The CREATE TABLE / ADD COLUMN /
// CREATE INDEX statements remain genuinely idempotent and are left ungated.
async function migrationDone(name: string) {
  const rows = await sql`SELECT 1 FROM schema_migrations WHERE name = ${name}`;
  return rows.length > 0;
}
async function markMigration(name: string) {
  await sql`INSERT INTO schema_migrations (name) VALUES (${name}) ON CONFLICT DO NOTHING`;
}

async function rotateShortInviteCodes(table: "users" | "groups") {
  const rows = table === "users"
    ? await sql`SELECT id FROM users WHERE length(invite_code) < 32 ORDER BY id`
    : await sql`SELECT id FROM groups WHERE length(invite_code) < 32 ORDER BY id`;

  for (const row of rows) {
    const id = Number(row.id);
    let rotated = false;
    for (let attempt = 0; attempt < 10; attempt++) {
      const inviteCode = randomBytes(16).toString("hex");
      try {
        const updated = table === "users"
          ? await sql`UPDATE users SET invite_code = ${inviteCode} WHERE id = ${id} AND length(invite_code) < 32 RETURNING 1`
          : await sql`UPDATE groups SET invite_code = ${inviteCode} WHERE id = ${id} AND length(invite_code) < 32 RETURNING 1`;
        rotated = true;
        if (updated.length === 0) break;
        break;
      } catch (err) {
        if (isUniqueViolation(err)) continue;
        throw err;
      }
    }
    if (!rotated) throw new Error(`Could not rotate legacy ${table} invite code for id ${id}`);
  }

  const remaining = table === "users"
    ? await sql`SELECT 1 FROM users WHERE length(invite_code) < 32 LIMIT 1`
    : await sql`SELECT 1 FROM groups WHERE length(invite_code) < 32 LIMIT 1`;
  if (remaining.length > 0) throw new Error(`Legacy short ${table} invite codes remain after migration`);
}

async function main() {
  // Ledger for one-time data-fixup migrations (see migrationDone/markMigration).
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`;

  // ----------------------------------------------------------------------------
  // INDEX / CONCURRENTLY NOTE
  // Every CREATE INDEX below is plain (write-blocking for the build duration) and
  // idempotent (IF NOT EXISTS). At this app's scale the tables are small, so plain
  // builds are fine and safe to re-run. If this migration is ever pointed at an
  // ALREADY-LARGE production table, build the indexes on the big money tables
  // (expenses, settlements, expense_shares, attachments, messages, activity) with
  // `CREATE INDEX CONCURRENTLY IF NOT EXISTS ...` run OUT OF BAND instead — plain
  // builds there would stall the 4s-poller write load. CONCURRENTLY cannot run
  // inside a transaction block (this script issues each statement on its own, so
  // it is usable) and can leave an INVALID index on failure, so pair it with a
  // pg_index.indisvalid check rather than relying on IF NOT EXISTS to skip it.
  // ----------------------------------------------------------------------------

  await sql`CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    invite_code TEXT UNIQUE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  // Erasure model: the money/identity tables (expenses.payer_id/created_by,
  // expense_shares.user_id, settlements.payer_id/recipient_id/created_by,
  // groups.created_by, activity.actor_id, messages.sender_id) reference users(id)
  // with the default NO ACTION (RESTRICT-like) — deliberately, since CASCADE there
  // would silently delete settled expenses and corrupt co-members' balances. So a
  // user is never hard-deleted; a future account-deletion endpoint should set
  // deleted_at (after asserting zero balances) and anonymize the profile.
  // getSessionUser() filters deleted_at IS NULL, so stamping it revokes access.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`;
  if (!(await migrationDone("dedupe_lowercase_usernames"))) {
    await sql`
      UPDATE users u
      SET username = 'sw_migrated_' || u.id || '_' || md5(u.username || ':' || u.id)
      WHERE EXISTS (
        SELECT 1 FROM users keep
        WHERE lower(keep.username) = lower(u.username)
          AND keep.id < u.id
      )`;
    await sql`UPDATE users SET username = lower(username) WHERE username <> lower(username)`;
    await markMigration("dedupe_lowercase_usernames");
  }
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS users_lower_username_idx ON users (lower(username))`;
  await rotateShortInviteCodes("users");
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'users_id_advisory_lock_range'
      ) THEN
        ALTER TABLE users ADD CONSTRAINT users_id_advisory_lock_range CHECK (id BETWEEN 1 AND 2147483647);
      END IF;
    END $$`;

  await sql`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id)`;

  await sql`CREATE TABLE IF NOT EXISTS auth_rate_limits (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, key)
  )`;

  await sql`CREATE TABLE IF NOT EXISTS friendships (
    user_a BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_b BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_a, user_b),
    CHECK (user_a < user_b)
  )`;
  // PK (user_a, user_b) only serves user_a; the friends list and the DM-visibility
  // subquery in the 4s sync poller also probe `user_b = X`, which would seq-scan.
  await sql`CREATE INDEX IF NOT EXISTS friendships_user_b_idx ON friendships (user_b)`;

  await sql`CREATE TABLE IF NOT EXISTS groups (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    invite_code TEXT UNIQUE NOT NULL,
    created_by BIGINT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`ALTER TABLE groups ADD COLUMN IF NOT EXISTS auto_reconcile_units BOOLEAN NOT NULL DEFAULT true`;
  await rotateShortInviteCodes("groups");
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'groups_id_advisory_lock_range'
      ) THEN
        ALTER TABLE groups ADD CONSTRAINT groups_id_advisory_lock_range CHECK (id BETWEEN 1 AND 2147483647);
      END IF;
    END $$`;

  await sql`CREATE TABLE IF NOT EXISTS group_members (
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (group_id, user_id)
  )`;
  // Reverse lookup "which groups is this user in" (sync poller, sidebar, activity,
  // relationship checks) cannot use the (group_id, user_id) PK — index user_id.
  await sql`CREATE INDEX IF NOT EXISTS group_members_user_idx ON group_members (user_id)`;

  await sql`CREATE TABLE IF NOT EXISTS group_units (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 40),
    created_by BIGINT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (id, group_id)
  )`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS group_units_group_name_idx
    ON group_units (group_id, lower(btrim(name)))`;

  await sql`CREATE TABLE IF NOT EXISTS categories (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'tag',
    owner_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
    UNIQUE (owner_id, name)
  )`;

  await sql`CREATE TABLE IF NOT EXISTS expenses (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL,
    converted_cents BIGINT NOT NULL CHECK (converted_cents > 0),
    fx_rate NUMERIC NOT NULL DEFAULT 1,
    expense_date DATE NOT NULL,
    payer_id BIGINT NOT NULL REFERENCES users(id),
    category_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
    notes TEXT NOT NULL DEFAULT '',
    split_method TEXT NOT NULL CHECK (split_method IN ('equal','exact','percentage','shares','itemized')),
    itemized_tax_cents BIGINT NOT NULL DEFAULT 0 CHECK (itemized_tax_cents >= 0),
    itemized_tip_cents BIGINT NOT NULL DEFAULT 0 CHECK (itemized_tip_cents >= 0),
    recurring_id BIGINT,
    created_by BIGINT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS itemized_tax_cents BIGINT NOT NULL DEFAULT 0 CHECK (itemized_tax_cents >= 0)`;
  await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS itemized_tip_cents BIGINT NOT NULL DEFAULT 0 CHECK (itemized_tip_cents >= 0)`;
  await sql`ALTER TABLE expenses ADD COLUMN IF NOT EXISTS unit_id BIGINT`;
  // group_balance_rows() filters expenses by group_id in its paid/owed CTEs and is
  // THE hottest read (per group page, per sidebar group, and lateral'd across all of
  // a user's groups on the friends page). Without this index each call seq-scans the
  // whole table. This single index is the highest-leverage fix in the audit.
  await sql`CREATE INDEX IF NOT EXISTS expenses_group_date_idx
    ON expenses (group_id, expense_date DESC, id DESC)`;
  await sql`DROP INDEX IF EXISTS expenses_group_idx`;
  await sql`CREATE INDEX IF NOT EXISTS expenses_date_idx
    ON expenses (expense_date DESC, id DESC)`;
  await markMigration("20261030_expense_date_index");
  await sql`CREATE INDEX IF NOT EXISTS expenses_title_search_idx
    ON expenses USING gin (title gin_trgm_ops)`;
  await sql`CREATE INDEX IF NOT EXISTS expenses_notes_search_idx
    ON expenses USING gin (notes gin_trgm_ops)`;
  // recurring_id has no FK by default and is joined by the anchor-day backfill below
  // and the recurring materializer. Partial index skips the many non-recurring rows.
  await sql`CREATE INDEX IF NOT EXISTS expenses_recurring_idx ON expenses (recurring_id) WHERE recurring_id IS NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS expenses_unit_idx ON expenses (group_id, unit_id) WHERE unit_id IS NOT NULL`;

  await sql`CREATE TABLE IF NOT EXISTS expense_shares (
    expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id),
    share_cents BIGINT NOT NULL CHECK (share_cents >= 0),
    raw_input NUMERIC,
    PRIMARY KEY (expense_id, user_id)
  )`;

  await sql`CREATE INDEX IF NOT EXISTS expense_shares_cover_idx
    ON expense_shares (expense_id) INCLUDE (user_id, share_cents)`;
  await markMigration("20261030_expense_share_cover_index");

  await sql`CREATE TABLE IF NOT EXISTS expense_items (
    id BIGSERIAL PRIMARY KEY,
    expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
    participant_ids BIGINT[] NOT NULL
  )`;
  await sql`CREATE INDEX IF NOT EXISTS expense_items_expense_idx ON expense_items (expense_id)`;

  await sql`CREATE TABLE IF NOT EXISTS group_obligations (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    owed_method TEXT NOT NULL CHECK (owed_method IN ('equal','exact','percentage','shares')),
    receive_method TEXT NOT NULL CHECK (receive_method IN ('equal','exact','percentage','shares')),
    created_by BIGINT NOT NULL REFERENCES users(id),
    client_request_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS group_obligations_group_idx ON group_obligations (group_id, id DESC)`;
  await sql`ALTER TABLE group_obligations ADD COLUMN IF NOT EXISTS client_request_id UUID`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS group_obligations_create_request_idx
    ON group_obligations (group_id, created_by, client_request_id)`;
  await sql`CREATE TABLE IF NOT EXISTS group_obligation_create_requests (
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    created_by BIGINT NOT NULL REFERENCES users(id),
    client_request_id UUID NOT NULL,
    request_payload TEXT NOT NULL,
    obligation_id BIGINT NOT NULL,
    PRIMARY KEY (group_id, created_by, client_request_id)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS group_obligation_allocations (
    obligation_id BIGINT NOT NULL REFERENCES group_obligations(id) ON DELETE CASCADE,
    side TEXT NOT NULL CHECK (side IN ('owes','receives')),
    user_id BIGINT NOT NULL REFERENCES users(id),
    share_cents BIGINT NOT NULL CHECK (share_cents >= 0),
    raw_input NUMERIC,
    PRIMARY KEY (obligation_id, side, user_id)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS group_obligation_allocations_user_idx
    ON group_obligation_allocations (user_id)`;

  await sql`CREATE TABLE IF NOT EXISTS attachments (
    id BIGSERIAL PRIMARY KEY,
    expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  // The group expense list runs a correlated COUNT(*) on attachments per row, and
  // ON DELETE CASCADE from expenses must find children by expense_id — both seq-scan
  // this (wide, BYTEA) table without an expense_id index.
  await sql`CREATE INDEX IF NOT EXISTS attachments_expense_idx ON attachments (expense_id)`;

  await sql`CREATE TABLE IF NOT EXISTS settlements (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT REFERENCES groups(id) ON DELETE CASCADE,
    payer_id BIGINT NOT NULL REFERENCES users(id),
    recipient_id BIGINT NOT NULL REFERENCES users(id),
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL,
    converted_cents BIGINT NOT NULL CHECK (converted_cents > 0),
    settled_date DATE NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_by BIGINT NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (payer_id <> recipient_id)
  )`;
  await sql`ALTER TABLE settlements ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`;
  await sql`ALTER TABLE settlements ADD COLUMN IF NOT EXISTS unit_id BIGINT`;
  // group_balance_rows() sums settlements by group_id twice (settled_out/settled_in);
  // friend balances probe the group-less direct settlements by `payer_id = X OR
  // recipient_id = X` (the planner BitmapOrs the two single-column indexes).
  await sql`CREATE INDEX IF NOT EXISTS settlements_group_date_idx
    ON settlements (group_id, settled_date DESC, id DESC)`;
  await sql`DROP INDEX IF EXISTS settlements_group_idx`;
  await sql`CREATE INDEX IF NOT EXISTS settlements_payer_idx ON settlements (payer_id)`;
  await sql`CREATE INDEX IF NOT EXISTS settlements_recipient_idx ON settlements (recipient_id)`;
  await sql`CREATE INDEX IF NOT EXISTS settlements_unit_idx ON settlements (group_id, unit_id) WHERE unit_id IS NOT NULL`;

  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_unit_group_fk') THEN
        ALTER TABLE expenses ADD CONSTRAINT expenses_unit_group_fk
          FOREIGN KEY (unit_id, group_id) REFERENCES group_units(id, group_id);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'settlements_unit_group_fk') THEN
        ALTER TABLE settlements ADD CONSTRAINT settlements_unit_group_fk
          FOREIGN KEY (unit_id, group_id) REFERENCES group_units(id, group_id);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'settlements_unit_needs_group') THEN
        ALTER TABLE settlements ADD CONSTRAINT settlements_unit_needs_group
          CHECK (unit_id IS NULL OR group_id IS NOT NULL);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'expenses_unit_no_conversion') THEN
        ALTER TABLE expenses ADD CONSTRAINT expenses_unit_no_conversion
          CHECK (unit_id IS NULL OR (converted_cents = amount_cents AND fx_rate = 1));
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'settlements_unit_no_conversion') THEN
        ALTER TABLE settlements ADD CONSTRAINT settlements_unit_no_conversion
          CHECK (unit_id IS NULL OR converted_cents = amount_cents);
      END IF;
    END $$`;

  await markMigration("20261205_group_balance_single_scan");

  await sql`
    CREATE TABLE IF NOT EXISTS group_member_balance_cache (
      group_id bigint NOT NULL,
      user_id bigint NOT NULL,
      net_cents bigint NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id)
    )
  `;

  await sql`
    ALTER TABLE group_member_balance_cache
    DROP CONSTRAINT IF EXISTS group_member_balance_cache_group_id_fkey
  `;

  await sql`
    ALTER TABLE group_member_balance_cache
    DROP CONSTRAINT IF EXISTS group_member_balance_cache_user_id_fkey
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
    CREATE OR REPLACE FUNCTION refresh_group_balance_cache(target_group_id bigint)
    RETURNS void
    LANGUAGE plpgsql
    AS $$
    DECLARE
      write_gen text;
      refreshed text;
      group_marker text;
    BEGIN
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

      PERFORM pg_advisory_xact_lock(174832, target_group_id::int);

      IF NOT EXISTS (SELECT 1 FROM groups WHERE id = target_group_id) THEN
        DELETE FROM group_member_balance_cache WHERE group_id = target_group_id;
      ELSE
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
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
    $$
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expenses_dirty ON expenses
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expenses_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON expenses
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_dirty ON expense_shares
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expense_shares_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON expense_shares
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_settlements_dirty ON settlements
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_settlements_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON settlements
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_obligations_dirty ON group_obligations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_obligations_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON group_obligations
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_allocations_dirty ON group_obligation_allocations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_allocations_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON group_obligation_allocations
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_members_dirty ON group_members
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_members_dirty
    BEFORE INSERT OR UPDATE OR DELETE ON group_members
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_users_dirty ON users
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_users_dirty
    BEFORE UPDATE OR DELETE ON users
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_groups_dirty ON groups
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_groups_dirty
    BEFORE UPDATE OR DELETE ON groups
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_mark_dirty()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expenses_insert ON expenses
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expenses_insert
    AFTER INSERT ON expenses
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expenses_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expenses_update ON expenses
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expenses_update
    AFTER UPDATE ON expenses
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expenses_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expenses_delete ON expenses
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expenses_delete
    AFTER DELETE ON expenses
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expenses_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_insert ON expense_shares
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expense_shares_insert
    AFTER INSERT ON expense_shares
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expense_shares_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_update ON expense_shares
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expense_shares_update
    AFTER UPDATE ON expense_shares
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expense_shares_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_expense_shares_delete ON expense_shares
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_expense_shares_delete
    AFTER DELETE ON expense_shares
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_expense_shares_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_settlements_insert ON settlements
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_settlements_insert
    AFTER INSERT ON settlements
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_settlements_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_settlements_update ON settlements
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_settlements_update
    AFTER UPDATE ON settlements
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_settlements_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_settlements_delete ON settlements
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_settlements_delete
    AFTER DELETE ON settlements
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_settlements_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_obligations_insert ON group_obligations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_obligations_insert
    AFTER INSERT ON group_obligations
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_obligations_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_obligations_update ON group_obligations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_obligations_update
    AFTER UPDATE ON group_obligations
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_obligations_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_obligations_delete ON group_obligations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_obligations_delete
    AFTER DELETE ON group_obligations
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_obligations_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_allocations_insert ON group_obligation_allocations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_allocations_insert
    AFTER INSERT ON group_obligation_allocations
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_allocations_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_allocations_update ON group_obligation_allocations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_allocations_update
    AFTER UPDATE ON group_obligation_allocations
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_allocations_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_allocations_delete ON group_obligation_allocations
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_allocations_delete
    AFTER DELETE ON group_obligation_allocations
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_allocations_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_members_insert ON group_members
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_members_insert
    AFTER INSERT ON group_members
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_members_insert()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_members_update ON group_members
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_members_update
    AFTER UPDATE ON group_members
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_members_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_members_delete ON group_members
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_members_delete
    AFTER DELETE ON group_members
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_members_delete()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_users_update ON users
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_users_update
    AFTER UPDATE ON users
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_users_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_groups_update ON groups
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_groups_update
    AFTER UPDATE ON groups
    REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_groups_update()
  `;

  await sql`
    DROP TRIGGER IF EXISTS group_balance_cache_groups_delete ON groups
  `;

  await sql`
    CREATE TRIGGER group_balance_cache_groups_delete
    AFTER DELETE ON groups
    REFERENCING OLD TABLE AS old_rows
    FOR EACH STATEMENT
    EXECUTE FUNCTION group_balance_cache_groups_delete()
  `;

  await sql`
    INSERT INTO group_member_balance_cache (group_id, user_id, net_cents)
    SELECT g.id, b.user_id, b.net_cents
    FROM groups g
    CROSS JOIN LATERAL group_balance_rows_compute(g.id) b
    ON CONFLICT (group_id, user_id) DO UPDATE SET net_cents = EXCLUDED.net_cents
  `;

  await sql`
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
    $$
  `;

  await markMigration("20261208_group_balance_cache");
  await markMigration("20261225_group_balance_cache_lock");

  await sql`CREATE OR REPLACE FUNCTION group_unit_totals(target_group_id bigint)
    RETURNS TABLE(unit_id bigint, unit_name text, user_id bigint, display_name text,
      paid_cents bigint, owed_cents bigint, settled_out_cents bigint, settled_in_cents bigint)
    LANGUAGE sql
    STABLE
    AS $$
      WITH paid AS (
        SELECT e.unit_id, e.payer_id AS user_id, SUM(e.amount_cents)::bigint AS cents
        FROM expenses e
        WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL
        GROUP BY e.unit_id, e.payer_id
      ),
      owed AS (
        SELECT e.unit_id, es.user_id, SUM(es.share_cents)::bigint AS cents
        FROM expense_shares es
        JOIN expenses e ON e.id = es.expense_id
        WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL
        GROUP BY e.unit_id, es.user_id
      ),
      settled_out AS (
        SELECT s.unit_id, s.payer_id AS user_id, SUM(s.amount_cents)::bigint AS cents
        FROM settlements s
        WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL
        GROUP BY s.unit_id, s.payer_id
      ),
      settled_in AS (
        SELECT s.unit_id, s.recipient_id AS user_id, SUM(s.amount_cents)::bigint AS cents
        FROM settlements s
        WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL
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
    $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_totals_for_viewer(target_group_id bigint, target_user_id bigint)
    RETURNS TABLE(unit_id bigint, unit_name text, user_id bigint, display_name text,
      paid_cents bigint, owed_cents bigint, settled_out_cents bigint, settled_in_cents bigint)
    LANGUAGE sql
    STABLE
    AS $$
      WITH paid AS (
        SELECT e.unit_id, SUM(e.amount_cents)::bigint AS cents
        FROM expenses e
        WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL AND e.payer_id = target_user_id
        GROUP BY e.unit_id
      ),
      owed AS (
        SELECT e.unit_id, SUM(es.share_cents)::bigint AS cents
        FROM expense_shares es
        JOIN expenses e ON e.id = es.expense_id
        WHERE e.group_id = target_group_id AND e.unit_id IS NOT NULL AND es.user_id = target_user_id
        GROUP BY e.unit_id
      ),
      settled_out AS (
        SELECT s.unit_id, SUM(s.amount_cents)::bigint AS cents
        FROM settlements s
        WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL AND s.payer_id = target_user_id
        GROUP BY s.unit_id
      ),
      settled_in AS (
        SELECT s.unit_id, SUM(s.amount_cents)::bigint AS cents
        FROM settlements s
        WHERE s.group_id = target_group_id AND s.unit_id IS NOT NULL AND s.recipient_id = target_user_id
        GROUP BY s.unit_id
      )
      SELECT gu.id, gu.name, target_user_id, u.display_name,
        COALESCE(p.cents, 0)::bigint, COALESCE(o.cents, 0)::bigint,
        COALESCE(so.cents, 0)::bigint, COALESCE(si.cents, 0)::bigint
      FROM group_units gu
      JOIN group_members gm ON gm.group_id = gu.group_id AND gm.user_id = target_user_id
      JOIN users u ON u.id = gm.user_id
      LEFT JOIN paid p ON p.unit_id = gu.id
      LEFT JOIN owed o ON o.unit_id = gu.id
      LEFT JOIN settled_out so ON so.unit_id = gu.id
      LEFT JOIN settled_in si ON si.unit_id = gu.id
      WHERE gu.group_id = target_group_id
    $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_directed_core(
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
          SELECT gu.id, gu.name, rows.debtor_id, rows.creditor_id, rows.amount_cents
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
          ORDER BY gu.name, rows.debtor_id, rows.creditor_id;
      END;
    $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_directed(target_group_id bigint, exclude_settlement_id bigint DEFAULT NULL)
    RETURNS TABLE(unit_id bigint, unit_name text, debtor_id bigint, creditor_id bigint, amount_cents bigint)
    LANGUAGE sql
    STABLE
    AS $$
      SELECT * FROM group_unit_directed_core(target_group_id, exclude_settlement_id, NULL)
    $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_directed_for_viewer(
    target_group_id bigint, target_user_id bigint, exclude_settlement_id bigint DEFAULT NULL
  )
    RETURNS TABLE(unit_id bigint, unit_name text, debtor_id bigint, creditor_id bigint, amount_cents bigint)
    LANGUAGE sql
    STABLE
    AS $$
      SELECT * FROM group_unit_directed_core(target_group_id, exclude_settlement_id, target_user_id)
    $$`;

  await sql`DROP FUNCTION IF EXISTS unit_directed_obligation(bigint, bigint, bigint, bigint)`;
  await sql`DROP FUNCTION IF EXISTS unit_directed_obligation(bigint, bigint, bigint, bigint, bigint)`;
  await sql`CREATE OR REPLACE FUNCTION unit_directed_obligation(
    target_group_id bigint, target_unit_id bigint, target_debtor_id bigint, target_creditor_id bigint,
    exclude_settlement_id bigint DEFAULT NULL
  )
  RETURNS bigint
  LANGUAGE sql
  STABLE
  AS $$
    SELECT COALESCE(SUM(d.amount_cents), 0)
    FROM group_unit_directed_for_viewer(target_group_id, target_debtor_id, exclude_settlement_id) d
    WHERE d.unit_id = target_unit_id
      AND d.debtor_id = target_debtor_id
      AND d.creditor_id = target_creditor_id
  $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_viewer_rows(target_group_id bigint, target_user_id bigint)
  RETURNS TABLE(unit_id bigint, unit_name text, reconcile boolean, net_cents bigint, owes_cents bigint, owed_cents bigint)
  LANGUAGE sql
  STABLE
  AS $$
    WITH totals AS MATERIALIZED (
      SELECT * FROM group_unit_totals_for_viewer(target_group_id, target_user_id)
    ),
    directed AS MATERIALIZED (
      SELECT * FROM group_unit_directed_for_viewer(target_group_id, target_user_id)
    )
    SELECT gu.id, gu.name, g.auto_reconcile_units,
      COALESCE(t.paid_cents - t.owed_cents + t.settled_out_cents - t.settled_in_cents, 0)::bigint,
      COALESCE(d.owes_cents, 0)::bigint,
      COALESCE(d.owed_cents, 0)::bigint
    FROM group_units gu
    JOIN groups g ON g.id = gu.group_id
    LEFT JOIN totals t ON t.unit_id = gu.id AND t.user_id = target_user_id
    LEFT JOIN LATERAL (
      SELECT
        SUM(GREATEST(pair.forward, 0) + GREATEST(-pair.reverse, 0)) AS owes_cents,
        SUM(GREATEST(pair.reverse, 0) + GREATEST(-pair.forward, 0)) AS owed_cents
      FROM (
        SELECT
          SUM(CASE WHEN d.debtor_id = target_user_id THEN d.amount_cents ELSE 0 END) AS forward,
          SUM(CASE WHEN d.creditor_id = target_user_id THEN d.amount_cents ELSE 0 END) AS reverse
        FROM directed d
        WHERE d.unit_id = gu.id AND (d.debtor_id = target_user_id OR d.creditor_id = target_user_id)
        GROUP BY CASE WHEN d.debtor_id = target_user_id THEN d.creditor_id ELSE d.debtor_id END
      ) pair
    ) d ON true
    WHERE gu.group_id = target_group_id
    ORDER BY gu.name, gu.id
  $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_data(target_group_id bigint)
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  AS $$
    WITH totals AS MATERIALIZED (
      SELECT * FROM group_unit_totals(target_group_id)
    ),
    directed AS MATERIALIZED (
      SELECT * FROM group_unit_directed(target_group_id)
    ),
    people AS (
      SELECT u.id, u.display_name
      FROM users u
      WHERE u.id IN (
        SELECT t.user_id FROM totals t
        UNION
        SELECT d.debtor_id FROM directed d
        UNION
        SELECT d.creditor_id FROM directed d
      )
      AND NOT EXISTS (
        SELECT 1 FROM group_members gm
        WHERE gm.group_id = target_group_id AND gm.user_id = u.id
      )
    )
    SELECT CASE WHEN EXISTS (SELECT 1 FROM group_units gu WHERE gu.group_id = target_group_id) THEN
      jsonb_build_object(
        'units', (SELECT jsonb_agg(jsonb_build_object('id', gu.id, 'name', gu.name) ORDER BY gu.name, gu.id)
          FROM group_units gu WHERE gu.group_id = target_group_id),
        'totals', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'unitId', t.unit_id, 'userId', t.user_id,
            'paidCents', t.paid_cents, 'owedCents', t.owed_cents,
            'settledOutCents', t.settled_out_cents, 'settledInCents', t.settled_in_cents)
            ORDER BY t.unit_id, t.user_id), '[]'::jsonb)
          FROM totals t),
        'directed', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'unitId', d.unit_id, 'debtorId', d.debtor_id,
            'creditorId', d.creditor_id, 'amountCents', d.amount_cents)
            ORDER BY d.unit_id, d.debtor_id, d.creditor_id), '[]'::jsonb)
          FROM directed d),
        'people', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
            'userId', p.id, 'displayName', p.display_name) ORDER BY p.id), '[]'::jsonb)
          FROM people p)
      )
    END
  $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_viewer_json(target_group_id bigint, target_user_id bigint)
  RETURNS jsonb
  LANGUAGE sql
  STABLE
  AS $$
    SELECT CASE WHEN EXISTS (SELECT 1 FROM group_units gu WHERE gu.group_id = target_group_id)
      THEN COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'unitId', u.unit_id, 'name', u.unit_name, 'reconcile', u.reconcile,
        'netCents', u.net_cents, 'owesCents', u.owes_cents, 'owedCents', u.owed_cents)
        ORDER BY u.unit_name, u.unit_id)
        FROM group_unit_viewer_rows(target_group_id, target_user_id) u), '[]'::jsonb)
      ELSE '[]'::jsonb END
  $$`;

  await sql`CREATE OR REPLACE FUNCTION group_unit_member_unsettled(target_group_id bigint, target_user_id bigint)
  RETURNS TABLE(unit_id bigint, unit_name text, reconcile boolean, net_cents bigint, owes_cents bigint, owed_cents bigint)
  LANGUAGE sql
  STABLE
  AS $$
    SELECT v.unit_id, v.unit_name, v.reconcile, v.net_cents, v.owes_cents, v.owed_cents
    FROM group_unit_viewer_rows(target_group_id, target_user_id) v
    WHERE (v.reconcile AND v.net_cents <> 0)
       OR (NOT v.reconcile AND (v.owes_cents <> 0 OR v.owed_cents <> 0))
    ORDER BY v.unit_name, v.unit_id
  $$`;

  await sql`CREATE TABLE IF NOT EXISTS recurring_expenses (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency TEXT NOT NULL,
    payer_id BIGINT NOT NULL REFERENCES users(id),
    category_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
    participant_ids BIGINT[] NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    cadence TEXT NOT NULL CHECK (cadence IN ('weekly','monthly')),
    next_date DATE NOT NULL,
    anchor_day INT,
	    active BOOLEAN NOT NULL DEFAULT true,
	    created_by BIGINT NOT NULL REFERENCES users(id),
	    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
	  )`;

	  await sql`ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS anchor_day INT`;
	  await sql`ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`;
  await sql`ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS unit_id BIGINT`;
  await sql`CREATE INDEX IF NOT EXISTS recurring_expenses_group_idx ON recurring_expenses (group_id, id)`;
  await sql`CREATE INDEX IF NOT EXISTS recurring_expenses_due_idx
    ON recurring_expenses (group_id, next_date, id) WHERE active`;
  await sql`CREATE INDEX IF NOT EXISTS recurring_expenses_unit_idx
    ON recurring_expenses (group_id, unit_id) WHERE unit_id IS NOT NULL`;
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'recurring_expenses_unit_group_fk') THEN
        ALTER TABLE recurring_expenses ADD CONSTRAINT recurring_expenses_unit_group_fk
          FOREIGN KEY (unit_id, group_id) REFERENCES group_units(id, group_id);
      END IF;
    END $$`;
  if (!(await migrationDone("backfill_recurring_anchor_day"))) {
    await sql`
      UPDATE recurring_expenses r
      SET anchor_day = CASE
        WHEN r.cadence = 'monthly' THEN GREATEST(
          EXTRACT(DAY FROM r.next_date)::int,
          COALESCE((
            SELECT MAX(EXTRACT(DAY FROM e.expense_date)::int)
            FROM expenses e
            WHERE e.recurring_id = r.id
          ), 0)
        )
        ELSE EXTRACT(DAY FROM r.next_date)::int
      END
      WHERE r.anchor_day IS NULL`;
    await markMigration("backfill_recurring_anchor_day");
  }

  // expenses.recurring_id was a bare BIGINT with no referential integrity. Null out
  // any dangling references (rules are soft-stopped, not deleted, so there should be
  // none), then add a guarded FK with ON DELETE SET NULL so already-materialized
  // expenses survive if a rule is ever hard-deleted. Guard mirrors the advisory-lock
  // CHECK constraints above so re-running migrate is a no-op.
  await sql`
    UPDATE expenses e SET recurring_id = NULL
    WHERE recurring_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM recurring_expenses r WHERE r.id = e.recurring_id)`;
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'expenses_recurring_fk'
      ) THEN
        ALTER TABLE expenses
          ADD CONSTRAINT expenses_recurring_fk
          FOREIGN KEY (recurring_id) REFERENCES recurring_expenses(id) ON DELETE SET NULL;
      END IF;
    END $$`;

  await sql`CREATE TABLE IF NOT EXISTS activity (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT REFERENCES groups(id) ON DELETE CASCADE,
    actor_id BIGINT NOT NULL REFERENCES users(id),
    type TEXT NOT NULL,
    summary TEXT NOT NULL,
    data JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS activity_group_idx ON activity (group_id, id)`;
  await sql`CREATE INDEX IF NOT EXISTS activity_direct_actor_idx
    ON activity (actor_id, id) WHERE group_id IS NULL`;
  await sql`CREATE INDEX IF NOT EXISTS activity_visible_users_idx
    ON activity USING gin ((data->'visibleUserIds')) WHERE group_id IS NULL`;
  await sql`CREATE INDEX IF NOT EXISTS activity_expense_edited_idx
    ON activity ((data->>'expenseId'), id DESC) WHERE type = 'expense.edited'`;
  await sql`CREATE INDEX IF NOT EXISTS activity_group_balance_idx
    ON activity (group_id, id DESC)
    WHERE type IN ('group_balance.added', 'group_balance.edited', 'group_balance.deleted')`;
  await markMigration("20261205_activity_hot_indexes");

  await sql`CREATE TABLE IF NOT EXISTS messages (
    id BIGSERIAL PRIMARY KEY,
    channel TEXT NOT NULL CHECK (channel IN ('group','dm')),
    group_id BIGINT REFERENCES groups(id) ON DELETE CASCADE,
    dm_a BIGINT REFERENCES users(id) ON DELETE CASCADE,
    dm_b BIGINT REFERENCES users(id) ON DELETE CASCADE,
    sender_id BIGINT NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
      (channel = 'group' AND group_id IS NOT NULL) OR
      (channel = 'dm' AND dm_a IS NOT NULL AND dm_b IS NOT NULL AND dm_a < dm_b)
    )
  )`;
  await sql`CREATE INDEX IF NOT EXISTS messages_group_idx ON messages (group_id, id)`;
  await sql`CREATE INDEX IF NOT EXISTS messages_dm_idx ON messages (dm_a, dm_b, id)`;
  await sql`CREATE INDEX IF NOT EXISTS messages_dm_b_idx
    ON messages (dm_b, dm_a, id) INCLUDE (sender_id) WHERE channel = 'dm'`;
  await markMigration("20261030_message_participant_index");
  await sql`CREATE INDEX IF NOT EXISTS messages_body_search_idx
    ON messages USING gin (body gin_trgm_ops)`;

  await sql`CREATE TABLE IF NOT EXISTS fx_rates (
    currency TEXT PRIMARY KEY,
    rate_per_usd NUMERIC NOT NULL,
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;

  // One-time account recovery codes. Each code is scrypt-hashed (never stored
  // plaintext) and single-use; spending one stamps used_at.
  await sql`CREATE TABLE IF NOT EXISTS recovery_codes (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS recovery_codes_user_idx ON recovery_codes (user_id)`;

  // Per-expense comment threads (Splitwise-style discussion on a single bill).
  await sql`CREATE TABLE IF NOT EXISTS expense_comments (
    id BIGSERIAL PRIMARY KEY,
    expense_id BIGINT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    author_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS expense_comments_idx ON expense_comments (expense_id, id)`;

  // Per-user read cursors. `scope` is a string like 'activity',
  // 'msg:group:<id>', or 'msg:dm:<friendId>'; last_id is the highest id the
  // user has seen in that scope. Drives unread badges.
  await sql`CREATE TABLE IF NOT EXISTS read_state (
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,
    last_id BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, scope)
  )`;

  // Settle-up nudges. A reminder from one user to another (optionally scoped to
  // a group) to settle an outstanding balance. Surfaces as the recipient's
  // notification until they dismiss it (seen_at).
  await sql`CREATE TABLE IF NOT EXISTS nudges (
    id BIGSERIAL PRIMARY KEY,
    from_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id BIGINT REFERENCES groups(id) ON DELETE CASCADE,
    note TEXT NOT NULL DEFAULT '',
    seen_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS nudges_to_idx ON nudges (to_id, id)`;
  await sql`CREATE INDEX IF NOT EXISTS nudges_unseen_to_idx ON nudges (to_id, id) WHERE seen_at IS NULL`;

  // Pending friend requests. Adding a friend by code now creates a request the
  // recipient accepts or declines, instead of an instant two-way friendship.
  await sql`CREATE TABLE IF NOT EXISTS friend_requests (
    id BIGSERIAL PRIMARY KEY,
    from_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (from_id, to_id),
    CHECK (from_id <> to_id)
  )`;
  if (!(await migrationDone("dedupe_friend_requests"))) {
    await sql`
      DELETE FROM friend_requests fr
      USING friend_requests newer
      WHERE LEAST(fr.from_id, fr.to_id) = LEAST(newer.from_id, newer.to_id)
        AND GREATEST(fr.from_id, fr.to_id) = GREATEST(newer.from_id, newer.to_id)
        AND fr.id < newer.id`;
    await markMigration("dedupe_friend_requests");
  }
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS friend_requests_pair_idx
    ON friend_requests (LEAST(from_id, to_id), GREATEST(from_id, to_id))`;
  // The 4s sync poller and the friends list probe `to_id = X` (incoming requests
  // + the MAX(id) cursor); the pair index leads with LEAST/GREATEST and can't
  // serve a bare `to_id` lookup, so this is the one un-indexed hot-path predicate.
  await sql`CREATE INDEX IF NOT EXISTS friend_requests_to_idx ON friend_requests (to_id, id)`;
  await sql`CREATE INDEX IF NOT EXISTS friend_requests_from_idx ON friend_requests (from_id, id)`;

  // Dedupe categories on the same case-insensitive key enforced by routes.
  // Repoint references to the lowest id per owner/name key, delete the rest,
  // then enforce uniqueness with partial expression indexes.
  if (!(await migrationDone("dedupe_categories"))) {
    await sql`
      UPDATE expenses e SET category_id = k.keep_id FROM (
        SELECT owner_id, lower(name) AS key_name, min(id) AS keep_id
        FROM categories
        GROUP BY owner_id, lower(name)
      ) k JOIN categories c ON c.owner_id IS NOT DISTINCT FROM k.owner_id AND lower(c.name) = k.key_name
      WHERE e.category_id = c.id AND e.category_id <> k.keep_id`;
    await sql`
      UPDATE recurring_expenses e SET category_id = k.keep_id FROM (
        SELECT owner_id, lower(name) AS key_name, min(id) AS keep_id
        FROM categories
        GROUP BY owner_id, lower(name)
      ) k JOIN categories c ON c.owner_id IS NOT DISTINCT FROM k.owner_id AND lower(c.name) = k.key_name
      WHERE e.category_id = c.id AND e.category_id <> k.keep_id`;
    await sql`
      DELETE FROM categories c WHERE c.id <> (
        SELECT min(id) FROM categories c2
        WHERE c2.owner_id IS NOT DISTINCT FROM c.owner_id
          AND lower(c2.name) = lower(c.name)
      )`;
    await markMigration("dedupe_categories");
  }
  await sql`DROP INDEX IF EXISTS categories_global_name_idx`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS categories_global_name_idx
    ON categories (lower(name)) WHERE owner_id IS NULL`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS categories_owner_lower_name_idx
    ON categories (owner_id, lower(name)) WHERE owner_id IS NOT NULL`;

  await sql`INSERT INTO categories (name, icon, owner_id) VALUES
    ('General','tag',NULL),
    ('Food & Drink','utensils',NULL),
    ('Groceries','shopping-cart',NULL),
    ('Rent','home',NULL),
    ('Utilities','zap',NULL),
    ('Travel','plane',NULL),
    ('Transport','car',NULL),
    ('Entertainment','clapperboard',NULL),
    ('Shopping','shopping-bag',NULL),
    ('Health','heart-pulse',NULL)
    ON CONFLICT DO NOTHING`;

  // Defense-in-depth: the core money invariant SUM(expense_shares.share_cents) =
  // expenses.amount_cents is otherwise guaranteed only by application code
  // (computeShares). Enforce it at the DB so a logic regression, partial write, or
  // manual data fix can never silently skew every co-member's balance. The trigger
  // is DEFERRABLE INITIALLY DEFERRED so it validates at transaction commit — the
  // expense write paths (insertExpense/updateExpense) wrap the expense row and all
  // of its shares in a single sql.transaction, so the check always sees a complete,
  // consistent expense. On cascade delete of the parent expense it is a no-op.
  await sql`
    CREATE OR REPLACE FUNCTION check_expense_shares_sum()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    DECLARE
      target_expense bigint;
      expected bigint;
      actual bigint;
    BEGIN
      target_expense := COALESCE(NEW.expense_id, OLD.expense_id);
      SELECT amount_cents INTO expected FROM expenses WHERE id = target_expense;
      IF NOT FOUND THEN
        RETURN NULL; -- parent expense already gone (cascade delete): nothing to check
      END IF;
      SELECT COALESCE(SUM(share_cents), 0) INTO actual
        FROM expense_shares WHERE expense_id = target_expense;
      IF actual <> expected THEN
        RAISE EXCEPTION 'expense_shares for expense % sum to % but amount_cents is %',
          target_expense, actual, expected;
      END IF;
      RETURN NULL;
    END;
    $$`;
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'expense_shares_sum_check') THEN
        CREATE CONSTRAINT TRIGGER expense_shares_sum_check
        AFTER INSERT OR UPDATE OR DELETE ON expense_shares
        DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION check_expense_shares_sum();
      END IF;
    END $$`;

  const invalidGroupObligations = await sql`
    SELECT go.id FROM group_obligations go
    LEFT JOIN group_obligation_allocations a ON a.obligation_id = go.id
    GROUP BY go.id
    HAVING COALESCE(SUM(a.share_cents) FILTER (WHERE a.side = 'owes'), 0) <> MAX(go.amount_cents)
        OR COALESCE(SUM(a.share_cents) FILTER (WHERE a.side = 'receives'), 0) <> MAX(go.amount_cents)
    LIMIT 1`;
  if (invalidGroupObligations.length) throw new Error("Existing group balance allocations do not match their totals");
  await sql`
    CREATE OR REPLACE FUNCTION check_group_obligation_allocations()
    RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE target_id bigint; expected bigint; owed bigint; received bigint;
    BEGIN
      IF TG_TABLE_NAME = 'group_obligations' THEN
        target_id := NEW.id;
      ELSIF TG_OP = 'DELETE' THEN
        target_id := OLD.obligation_id;
      ELSE
        target_id := NEW.obligation_id;
      END IF;
      SELECT amount_cents INTO expected FROM group_obligations WHERE id = target_id;
      IF NOT FOUND THEN RETURN NULL; END IF;
      SELECT COALESCE(SUM(share_cents) FILTER (WHERE side = 'owes'), 0),
        COALESCE(SUM(share_cents) FILTER (WHERE side = 'receives'), 0)
        INTO owed, received
      FROM group_obligation_allocations WHERE obligation_id = target_id;
      IF owed <> expected OR received <> expected THEN
        RAISE EXCEPTION 'group obligation % allocations do not match total', target_id;
      END IF;
      RETURN NULL;
    END;
    $$`;
  await sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'group_obligation_allocations_sum_check') THEN
        CREATE CONSTRAINT TRIGGER group_obligation_allocations_sum_check
        AFTER INSERT OR UPDATE OR DELETE ON group_obligation_allocations
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        EXECUTE FUNCTION check_group_obligation_allocations();
      END IF;
    END $$`;
  await sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'group_obligations_sum_check') THEN
        CREATE CONSTRAINT TRIGGER group_obligations_sum_check
        AFTER INSERT OR UPDATE OF amount_cents ON group_obligations
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        EXECUTE FUNCTION check_group_obligation_allocations();
      END IF;
    END $$`;
  await sql`
    CREATE OR REPLACE FUNCTION forbid_group_obligation_allocation_reparent()
    RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.obligation_id IS DISTINCT FROM OLD.obligation_id THEN
        RAISE EXCEPTION 'group balance allocation parent cannot change';
      END IF;
      RETURN NEW;
    END;
    $$`;
  await sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'group_obligation_allocations_immutable_parent') THEN
        CREATE TRIGGER group_obligation_allocations_immutable_parent
        BEFORE UPDATE OF obligation_id ON group_obligation_allocations
        FOR EACH ROW EXECUTE FUNCTION forbid_group_obligation_allocation_reparent();
      END IF;
    END $$`;

  await sql`ALTER TABLE groups ADD COLUMN IF NOT EXISTS ai_expense_chat_enabled BOOLEAN NOT NULL DEFAULT FALSE`;
  await sql`CREATE TABLE IF NOT EXISTS ai_chat_conversations (
    id BIGSERIAL PRIMARY KEY,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (group_id, user_id)
  )`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_conversations_group_user_idx
    ON ai_chat_conversations (group_id, user_id)`;
  await sql`CREATE TABLE IF NOT EXISTS ai_chat_messages (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'error')),
    router_meta JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS ai_chat_messages_conversation_idx
    ON ai_chat_messages (conversation_id, id)`;
  await sql`CREATE TABLE IF NOT EXISTS ai_chat_attachments (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
    message_id BIGINT REFERENCES ai_chat_messages(id) ON DELETE CASCADE,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
    size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3145728),
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS ai_chat_attachments_conversation_idx
    ON ai_chat_attachments (conversation_id, message_id)`;
  await sql`CREATE TABLE IF NOT EXISTS ai_chat_drafts (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
    group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('draft', 'confirmed', 'cancelled')),
    draft_json JSONB NOT NULL,
    confirm_request_id UUID,
    confirmed_expense_id BIGINT REFERENCES expenses(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_drafts_one_active_idx
    ON ai_chat_drafts (conversation_id) WHERE state = 'draft'`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_drafts_confirm_req_idx
    ON ai_chat_drafts (conversation_id, confirm_request_id) WHERE confirm_request_id IS NOT NULL`;
  await sql`CREATE INDEX IF NOT EXISTS ai_chat_drafts_conversation_idx
    ON ai_chat_drafts (conversation_id, id)`;
  await markMigration("20261205_ai_expense_chat");
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS evidence_links JSONB`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS source_refs JSONB`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS evidence_refs JSONB`;
  await sql`ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS source_refs JSONB`;
  await sql`ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS replaced_draft_id BIGINT REFERENCES ai_chat_drafts(id) ON DELETE SET NULL`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS ledger_check JSONB`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS app_event JSONB`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS proposal_draft_id BIGINT`;
  await sql`ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS proposal JSONB`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS client_request_id UUID`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_messages_client_request_idx
    ON ai_chat_messages (conversation_id, client_request_id)
    WHERE role = 'user' AND client_request_id IS NOT NULL`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS attempt_token UUID`;
  await sql`ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_messages_attempt_reply_idx
    ON ai_chat_messages (conversation_id, client_request_id)
    WHERE role = 'assistant' AND client_request_id IS NOT NULL`;
  await sql`ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS attempt_token UUID`;
  await sql`ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS receipt_message_id BIGINT REFERENCES ai_chat_messages(id) ON DELETE SET NULL`;
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'ai_chat_drafts' AND c.conname = 'ai_chat_drafts_state_check'
          AND pg_get_constraintdef(c.oid) LIKE '%staged%'
      ) THEN
        ALTER TABLE ai_chat_drafts DROP CONSTRAINT IF EXISTS ai_chat_drafts_state_check;
        ALTER TABLE ai_chat_drafts ADD CONSTRAINT ai_chat_drafts_state_check CHECK (state IN ('draft', 'staged', 'confirmed', 'cancelled', 'replaced'));
      END IF;
    END $$`;
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'ai_chat_messages' AND c.conname = 'ai_chat_messages_status_check'
          AND pg_get_constraintdef(c.oid) LIKE '%mismatch%'
      ) THEN
        ALTER TABLE ai_chat_messages DROP CONSTRAINT IF EXISTS ai_chat_messages_status_check;
        ALTER TABLE ai_chat_messages ADD CONSTRAINT ai_chat_messages_status_check CHECK (status IN ('complete', 'error', 'mismatch'));
      END IF;
    END $$`;
  await sql`CREATE TABLE IF NOT EXISTS ai_chat_compactions (
    id BIGSERIAL PRIMARY KEY,
    conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
    version INT NOT NULL CHECK (version > 0),
    through_message_id BIGINT NOT NULL REFERENCES ai_chat_messages(id) ON DELETE CASCADE,
    summary_json JSONB NOT NULL,
    summary_chars INT NOT NULL CHECK (summary_chars >= 0 AND summary_chars <= 4000),
    source_message_count INT NOT NULL CHECK (source_message_count > 0),
    source_chars INT NOT NULL CHECK (source_chars >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (conversation_id, version)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS ai_chat_compactions_conv_latest_idx
    ON ai_chat_compactions (conversation_id, version DESC)`;
  await sql`ALTER TABLE ai_chat_compactions ADD COLUMN IF NOT EXISTS source_refs JSONB`;
  await markMigration("20261205_ai_chat_compaction");
  await markMigration("20261206_ai_chat_source_refs");
  await markMigration("20260929_group_balances");
  await markMigration("20260929_group_balances_parent_check");
  await markMigration("20260929_group_balances_immutable_allocations");
  await markMigration("20260929_group_balances_create_requests");

  console.log("migration complete");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
