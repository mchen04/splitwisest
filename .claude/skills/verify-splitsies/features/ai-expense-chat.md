# AI expense chat

Covers the group-flagged private AI expense assistant (`AI Chat · <Group>` above friends in `/chat`), including cent-exact Eaters-only debt explanations with admissible links and durable budget-triggered conversation compaction.

## Preconditions

- Local database migrated with `scripts/migrations/20261205_ai_expense_chat.sql` and `scripts/migrations/20261205_ai_chat_compaction.sql` (or `scripts/migrate.ts`).
- `groups.ai_expense_chat_enabled = TRUE` on a fixture group only (default is `FALSE`).
- `MROUTER_URL` and `MROUTER_PASSWORD` set for server runtime (use a local mock router for deterministic local browser runs; use an authorized server-injected runtime for live Michael Router automatic proof).

## Recipe

1. Confirm `GET /api/conversations` omits `aiChats` and `GET /api/groups/<id>/ai-chat` returns `403` when `ai_expense_chat_enabled` is `FALSE`.
2. Enable `ai_expense_chat_enabled = TRUE` on the fixture group and verify `AI Chat · <Group>` appears above the friends/search list at both desktop (`1280x800`) and mobile (`390x844`) with zero horizontal overflow.
3. Send a text expense with a non-divisible total (e.g. `$10.00` split equally across 3 members) and verify the single editable Expense Preview shows exact integer shares (`$3.34`, `$3.33`, `$3.33`) and explicit rounding text, then cancel and confirm balances remain `0`.
4. Upload a receipt image with missing or unreadable details (including an obscured fee), verify targeted clarification without inventing numbers, send a follow-up correction with itemized amounts, tax, and tip, and verify the updated editable preview.
5. Confirm twice concurrently and retry once more with a new request ID; verify exactly one expense row and one balanced net delta in `group_balance_rows`.
6. In a single tab, focus the preview amount field, edit it (e.g. from `$10.00` to `$13.01`), and click Confirm directly without blurring first: verify no false another-tab conflict warning appears, the updated `$13.01` draft saves cleanly without a 409 race, and exactly one `$13.01` expense with exact shares is recorded.
7. Open the same active draft in two tabs (e.g. `$10.00`), edit and save a new revision (`$13.01`) in tab B, then confirm the stale `$10.00` preview in tab A: verify the server rejects the stale confirmation (`409`) without mutating the `$13.01` draft or recording a `$10.00` expense; then confirm `$13.01` from tab B and retry that confirmation safely (`idempotent: true`), while any further stale confirm from tab A still rejects (`409`).
8. Seed an isolated multi-member fixture ledger in the enabled group (both directions, partial repayment, group-balance adjustment, non-divisible rounding, third-party netting) plus a second group with separate expenses. Ask "Why do I owe <member> money?" and "<member> owes me — why?" plus shorthand follow-ups ("What about <other>?"). Verify cent-exact figures and direction match `group_balance_rows` and `simplifyDebts`, server-owned admissible links open the exact group expense or balances view, netting/incomplete attribution is disclosed honestly, cross-group prompts leak zero records/links, private chat isolation holds, and zero ledger writes occur on queries.
9. Drive a long fixture thread past the context budget to trigger persisted versioned compaction (`ai_chat_compactions`), verify full original scrollback remains readable via pagination/reload, continue the old topic after reload, mutate the fixture balance and verify fresh recalculation, revoke a record and then group/user access and verify zero stale fact or link leakage, and record matched before/after prompt size, latency, correctness, and first-compaction overhead.
10. Verify timeout leaves balances unchanged, another group member cannot read private history or attachment bytes, non-members and disabled groups get `403`, revoked (`deleted_at IS NOT NULL`) users get `401`, manual expenses still save, and turning `ai_expense_chat_enabled` back to `FALSE` hides and denies AI chat without changing existing balances.
