# AI expense chat

Covers the group-flagged private AI expense assistant (`AI Chat · <Group>` above friends in `/chat`).

## Preconditions

- Local database migrated with `scripts/migrations/20261205_ai_expense_chat.sql` (or `scripts/migrate.ts`).
- `groups.ai_expense_chat_enabled = TRUE` on a fixture group only (default is `FALSE`).
- `MROUTER_URL` and `MROUTER_PASSWORD` set for server runtime (use a local mock router for deterministic local browser runs; use the linked Vercel production runtime for live Michael Router automatic proof).

## Recipe

1. Confirm `GET /api/conversations` omits `aiChats` and `GET /api/groups/<id>/ai-chat` returns `403` when `ai_expense_chat_enabled` is `FALSE`.
2. Enable `ai_expense_chat_enabled = TRUE` on the fixture group and verify `AI Chat · <Group>` appears above the friends/search list at both desktop (`1280x800`) and mobile (`390x844`) with zero horizontal overflow.
3. Send a text expense with a non-divisible total (e.g. `$10.00` split equally across 3 members) and verify the single editable Expense Preview shows exact integer shares (`$3.34`, `$3.33`, `$3.33`) and explicit rounding text, then cancel and confirm balances remain `0`.
4. Upload a receipt image with missing details, verify targeted clarification without inventing numbers, send a follow-up correction with itemized amounts, tax, and tip, and verify the updated editable preview.
5. Confirm twice concurrently and retry once more with a new request ID; verify exactly one expense row and one balanced net delta in `group_balance_rows`.
6. In a single tab, focus the preview amount field, edit it (e.g. from `$10.00` to `$13.01`), and click Confirm directly without blurring first: verify no false another-tab conflict warning appears, the updated `$13.01` draft saves cleanly without a 409 race, and exactly one `$13.01` expense with exact shares is recorded.
7. Open the same active draft in two tabs (e.g. `$10.00`), edit and save a new revision (`$13.01`) in tab B, then confirm the stale `$10.00` preview in tab A: verify the server rejects the stale confirmation (`409`) without mutating the `$13.01` draft or recording a `$10.00` expense; then confirm `$13.01` from tab B and retry that confirmation safely (`idempotent: true`), while any further stale confirm from tab A still rejects (`409`).
8. Verify timeout leaves balances unchanged, another group member cannot read private history or attachment bytes, non-members and disabled groups get `403`, revoked (`deleted_at IS NOT NULL`) users get `401`, manual expenses still save, and turning `ai_expense_chat_enabled` back to `FALSE` hides and denies AI chat without changing existing balances.
