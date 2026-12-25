# Database

## Local setup

Start Docker Desktop and follow the [local run steps](../README.md#run-locally).
`pnpm db:local` starts Postgres 16 and a Neon HTTP proxy on loopback ports 5433 and 4444.
Each checkout gets separate containers and storage.
For concurrent checkouts, set unused `SPLITWISEST_PG_PORT` and `SPLITWISEST_PROXY_PORT` values before running the command.
Export the connection values it prints.
`pnpm db:local:down` deletes that checkout's local database volume.

Next.js reads local environment files; standalone scripts need exported values.
The shared guard rejects `neon.tech` and its subdomains unless `VERCEL=1` or `ALLOW_REMOTE_DB=1`.
`NODE_ENV=production` does not bypass the guard.

## Compute and wake rules

The production configuration uses Neon Free at 0.25 CU, with suspension after five idle minutes.
The estimated budget is about 15 CU-hours per month for three light users; it is not a billing cap.
Authenticated reads, writes, and scheduled delivery can wake the database.
Queries less than five minutes apart keep it awake.
Hidden tabs and tabs idle for two minutes must not poll sync.
Missing or malformed session cookies and API prefetches must not trigger queries.
Public pages, static assets, and `/api/version` do not query the database.
Well-formed unknown session tokens and real authentication attempts still query it.
See [sync rules](ARCHITECTURE.md#reads-and-sync) and [delivery schedules](NOTIFICATIONS.md#schedules-and-retries).

## Production migrations

Confirm the target before running a migration.
Provide `DATABASE_URL` through the process environment and leave `NEON_LOCAL_PROXY` unset for production.
Add `ALLOW_REMOTE_DB=1` only for intended remote access.

For a new database, apply the base schema and then notifications:

```sh
pnpm exec tsx scripts/migrate.ts
pnpm migrate:notifications
```

The base migration creates the current tables, constraints, indexes, and balance function.
It records one-time data fixes in `schema_migrations`.
Apply it before code that requires `users.deleted_at`.
Use scoped migrations for existing deployments instead of rerunning the broad bootstrap for each feature.

For an existing database without group balances, apply these files in order:

```sh
pnpm migrate:apply scripts/migrations/20260929_group_balances.sql
pnpm migrate:apply scripts/migrations/20260929_group_balances_parent_check.sql
pnpm migrate:apply scripts/migrations/20260929_group_balances_immutable_allocations.sql
pnpm migrate:apply scripts/migrations/20260929_group_balances_create_requests.sql
pnpm migrate:apply scripts/migrations/20261015_currency_balance_units.sql
pnpm migrate:apply scripts/migrations/20261114_group_units.sql
pnpm migrate:apply scripts/migrations/20261115_units_member_unsettled.sql
pnpm migrate:apply scripts/migrations/20261115_units_obligation_sum.sql
pnpm migrate:apply scripts/migrations/20261115_group_unit_people.sql
```

These install group balance tables, allocation guards, create receipts, and whole-unit currency allocation.
The group units migration adds `group_units`, nullable `unit_id` columns, the group-scoped unit foreign keys, and the `auto_reconcile_units` setting.
It also replaces `group_balance_rows` so money sums skip unit rows.
The member-unsettled migration makes cancelling-on leave checks follow net unit balances.
The obligation-sum migration lets former-member unit repayments match the combined obligation view.
The group-unit-people migration adds display names for former members to the existing unit data payload.
Preserve the previous balance function before replacing it.
Do not restore a function that ignores group balances while group balance entries exist.

The three `20261030_*` index migrations are applied in production on 2026-10-30.
Apply them to an existing database that lacks them:

```sh
pnpm migrate:apply scripts/migrations/20261030_expense_share_cover_index.sql
pnpm migrate:apply scripts/migrations/20261030_expense_date_index.sql
pnpm migrate:apply scripts/migrations/20261030_message_participant_index.sql
```

| Index | Purpose |
|---|---|
| `expense_shares_cover_idx` | Reads shares by expense with user and amount included. |
| `expenses_date_idx` | Reads cross-group expenses by date and ID. |
| `messages_dm_b_idx` | Reads direct messages through the second participant. |

The index files add indexes and migration records without changing application rows.
The base migration also creates these indexes.
These files build indexes without `CONCURRENTLY`; plan a separate concurrent build for large live tables.

`20261129_group_balance_fast_path.sql` replaces `group_balance_rows` with a faster form that returns the same rows.
Expenses whose converted amount equals their amount, outside JPY and KRW groups, now skip the remainder allocation.
Apply it to an existing database at any time; old and new code both work with either form:

```sh
pnpm migrate:apply scripts/migrations/20261129_group_balance_fast_path.sql
```

To roll back, apply the `group_balance_rows` definition from `20261114_group_units.sql` again.

`20261208_group_balance_cache.sql` replaces `group_balance_rows` with a primary-key lookup over `group_member_balance_cache`.
Statement-level triggers on expenses, expense shares, settlements, group obligations, their allocations, group members, user display names, and group currencies keep the cache equal to `group_balance_rows_compute`, the former canonical scan.
The migration backfills every existing group in the same transaction.
Apply it to an existing database:

```sh
pnpm migrate:apply scripts/migrations/20261208_group_balance_cache.sql
```

The guard snapshots `group_member_balance_cache` and `schema_migrations`; the cache table is new, so no existing rows change.
The base migration creates the same table, functions, and triggers for new databases.
To roll back, apply `20261205_group_balance_single_scan.sql` again; balance reads return to the canonical scan while the cache table and triggers remain.

`20261225_group_balance_cache_lock.sql` serializes `refresh_group_balance_cache` with a dedicated two-argument transaction advisory lock (`174832, target_group_id`), drops the cache table's foreign keys on `users` and `groups` (replacing cascade cleanup with `group_balance_cache_groups_delete` and `group_balance_cache_members_delete` so cache refreshes never take `FOR KEY SHARE` locks on `users` or `groups`), replaces the delete-and-reinsert refresh with a diff upsert, orders multi-group trigger loops by `group_id`, skips custom-unit rows and non-balance column updates, and deduplicates multiple cache refreshes within a single modifying CTE statement.
Apply it to an existing database that already has `20261208_group_balance_cache.sql`:

```sh
pnpm migrate:apply scripts/migrations/20261225_group_balance_cache_lock.sql
```

The guard snapshots `group_member_balance_cache` and `schema_migrations`, verifying no existing cache rows change while dropping the cache foreign keys, replacing functions, and adding the `BEFORE` dirty-marker triggers and `group_balance_cache_groups_delete`.
To roll back completely, drop the eight `group_balance_cache_*_dirty` `BEFORE` triggers (and `group_balance_cache_mark_dirty()`), drop `group_balance_cache_groups_delete` (trigger and function), re-add the `group_id` and `user_id` `ON DELETE CASCADE` foreign keys on `group_member_balance_cache`, and reapply `20261208_group_balance_cache.sql` to restore the previous refresh and trigger functions.

`20261225_group_unit_cache.sql` replaces custom-unit reads (`group_unit_data`, `group_unit_viewer_rows`, `group_unit_viewer_json`, `group_unit_member_unsettled`, `group_unit_totals`, `group_unit_directed`, and `unit_directed_obligation` without `exclude_settlement_id`) with primary-key lookups over `group_unit_totals_cache`, `group_unit_directed_cache`, `group_unit_viewer_cache`, and `group_unit_data_cache`.
Statement-level triggers on custom-unit rows in `expenses`, `expense_shares`, and `settlements` (plus `group_units`, `group_members` in groups with units, and `groups` deletes) keep the cache equal to `group_unit_totals_compute` and `group_unit_directed_core` under a dedicated two-argument advisory lock, while money-only writes skip refresh work.
`group_unit_data_cache` stores `former_user_ids` so `group_unit_data` resolves former-member display names live from `users` only when present, avoiding a `users` trigger.
The migration backfills every existing group with custom units in the same transaction.
Apply it to an existing database:

```sh
pnpm migrate:apply scripts/migrations/20261225_group_unit_cache.sql
```

The guard snapshots the four new unit cache tables and `schema_migrations`; the cache tables are new, so no existing rows change.
The base migration creates the same tables, functions, and triggers for new databases.
To roll back, first drop all 16 `group_unit_cache_*` triggers (`expenses`, `expense_shares`, `settlements`, `group_units`, `group_members`, and `groups`) so live writes stop refreshing the cache tables, then reapply `20261114_group_units.sql`, `20261115_units_member_unsettled.sql`, `20261115_units_obligation_sum.sql`, `20261115_group_unit_people.sql`, `20261208_group_balance_cache.sql`, and `20261225_group_balance_cache_lock.sql` in that order so custom-unit reads return to live scans while `group_balance_rows` keeps using the locked `group_member_balance_cache`.

The Splitsies rename changes the name in system-written activity and notification text.
Apply it to an existing database after the rename deploys:

```sh
pnpm migrate:notifications
pnpm migrate:apply scripts/migrations/20261129_splitsies_stored_text.sql --expect-change activity --expect-change notifications
```

The first command replaces the notification trigger text for new rows.
The second rewrites only the system-written sentences in existing rows.

## Guarded SQL runner

`pnpm migrate:apply <file.sql>` snapshots existing tables that the SQL directly writes.
It saves snapshots under the ignored `.migration-snapshots/` directory with file mode 600.
It then runs the migration and row checks in one transaction.
An existing row that changes or disappears fails the check and rolls back the transaction.
New rows are allowed.

| Option | Use |
|---|---|
| `--writes <table>` | Include tables affected through dynamic SQL, called functions, or triggers. |
| `--expect-change <table>` | Allow intended row changes; compare the result with its snapshot. |
| `--print-transaction` | Print guarded SQL without connecting. |

The runner ignores function definitions when finding writes.
It removes file-level BEGIN and COMMIT because it owns the transaction.
`pnpm migrate:notifications` uses this guard and verifies four tables and seven triggers.
It does not backfill historical notifications.

## Data rules

Amounts use integer cents; business dates use DATE and event times use TIMESTAMPTZ.
The driver returns BIGINT values as strings, bytea as hex, and DATE values as JavaScript dates.
Normalize those types before arithmetic, download responses, or date comparisons.

Expense deletion cascades to shares, items, and attachments.
Group deletion removes its scoped financial and message records.
Unit deletion is allowed only when no expense, settlement, or recurring expense references it.
Unit rows store `converted_cents = amount_cents` and `fx_rate = 1`.
Unit settlements always have a group.
Money references prevent hard deletion of referenced users; authentication excludes users with `deleted_at` set.
See [money rules](ARCHITECTURE.md#money-rules) before changing balances or deletion behavior.

## Database checks

Use disposable databases and a local HTTP proxy.
Apply the base and notification migrations with the chosen database exported.
Start the app with those same exports when a check uses HTTP.
Core and profile checks use `SPLITWISEST_BASE_URL`, which defaults to `http://localhost:3000`.

| Check | Required database | App |
|---|---|---|
| Money ledger and form | `splitwisest_money_qa`, loopback host | Default `http://127.0.0.1:3000`. |
| Units | `splitwisest_units_qa`, loopback host | `http://127.0.0.1:3392`. |
| Notifications | `splitwisest_notifications_qa`, localhost or 127.0.0.1 | Default `http://localhost:3467`. |
| Monthly reminders | `splitwisest_monthly_qa`, localhost, 127.0.0.1, or db.localtest.me | SQL checks need no app. |

Create the dedicated database with your local Postgres tools.
Set `DATABASE_URL` to that database and `NEON_LOCAL_PROXY` to its proxy.
Money checks verify that the app uses the same database before creating fixtures.
Generate one password for both money checks in the same shell:

```sh
export SPLITWISEST_MONEY_QA_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
pnpm verify:money-ledger
pnpm verify:money-form
unset SPLITWISEST_MONEY_QA_PASSWORD
```

The form check needs Chromium and the ledger fixtures.
`SPLITWISEST_BROWSER_URL` overrides its browser origin, for example when using local HTTPS.
Recreate the disposable money database before repeating the ledger check.
The units check needs the base, notification, and `20261114_group_units.sql` migrations.
It creates and removes its own users, groups, units, expenses, and settlements.
`pnpm verify:units-ui` drives the WebKit layout matrix and keeps screenshots outside git.
See [notification checks](NOTIFICATIONS.md#verification) for their configuration.

Index database checks need 10,000 expenses, group 21, and user 1 with expenses and direct messages.
Set `SCHEMA_TEST_DATABASE_URL` and `SCHEMA_TEST_PROXY_URL` to loopback URLs, then run:

```sh
pnpm exec vitest run src/lib/__tests__/schema-hot-indexes.test.ts src/lib/__tests__/migration-guard.test.ts
```

Without both URLs, the seeded database checks skip; migration-plan checks still run.
