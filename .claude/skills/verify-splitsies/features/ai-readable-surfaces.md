# AI-readable surfaces

The private assistant reads through two typed, read-only tools: `search_records` (kind + filters + keyset cursor) and `get_record` (one ref). Every result carries the r4 contract `ref`, `href`, `label`, `recordId`, `groupId`, `groupName`, and every stored citation/source ref goes through `accessibleRefs` / `sourceRefsAccessible` / `resolveStoredSourceRefs` in `src/lib/ai-answer-links.ts`.

| User-readable surface (route / table) | Tool + kind | App rule mirrored | Fields returned |
|---|---|---|---|
| Group expenses `GET /api/groups/[id]/expenses`, `GET /api/expenses/[id]`; `expenses` | `search_records` kind `expense`; `get_record` ref `expense:<id>` | `expenseAccessQuery` / `group_members` membership on `expenses.group_id` | title, date, amountCents, currency, convertedCents, payer, split method, notes (snippet), group; detail adds shares, items, tax, tip, category, unit, attachments metadata, comments, bounded edits |
| Expense items `expense_items` | expense hit `matched[]` field `item`; detail `items[]` | same expense group membership | item id, name snippet/name, amountCents, participantIds |
| Expense comments `GET/POST /api/expenses/[id]/comments`; `expense_comments` | `search_records` kind `comment`; `get_record` ref `comment:<id>`; expense hit `matched[]` field `comment` | expense group membership via `expenses` join | id, expenseId, expenseTitle, author, body (untrusted, capped), createdAt, group |
| Expense attachments metadata `GET /api/attachments/[id]`; `attachments` | `search_records` kind `receipt`; `get_record` ref `receipt:<id>`; detail `attachments[]` | expense group membership via `expenses` join | id, filename, mime, sizeBytes, createdAt, expenseId, expenseTitle, group. Bytes and file URLs are never selected |
| Settlements `GET /api/groups/[id]/settlements`, `GET /api/settlements`; `settlements` | `search_records` kind `payment`; `get_record` ref `payment:<id>` | group payment: `group_members`; outside group: viewer is payer or recipient | payer, recipient, amountCents, currency, convertedCents, date, note, unit, group |
| Group adjustments `group_obligations`, `group_obligation_allocations` | `search_records` kind `adjustment`; `get_record` ref `adjustment:<id>` | group membership | title, amountCents, date, allocations by side |
| Groups and membership `GET /api/groups`, `GET /api/groups/[id]`; `groups`, `group_members` | `search_records` kind `group`; `get_record` ref `group:<id>` | viewer is a current `group_members` row | name, currency, members (id, displayName, username), nets |
| People `GET /api/people/[userId]`; `users` (other users) | `search_records` kind `person`; `get_record` ref `person:<id>` | shared group or current friendship; `deleted_at IS NULL`; excludes self | id, displayName, username, sharedGroups. Never inviteCode/password_hash |
| Friend requests `GET /api/friends` (incomingRequests, outgoingRequests); `friend_requests` | `search_records` kind `friend_request`; `get_record` ref `friend_request:<id>` | caller is `from_id` or `to_id`; only the caller's own pending incoming and outgoing rows | id, direction (`incoming`/`outgoing`), other person's displayName and username, createdAt. Never invite codes; no actions |
| Group chat `GET/POST /api/groups/[id]/messages`; `messages.channel='group'` | `search_records` kind `message`; `get_record` ref `message:<id>` | viewer is a member of `messages.group_id` | id, channel, sender, body (untrusted, capped), createdAt, group |
| Direct chat `GET/POST /api/dm/[friendId]/messages`; `messages.channel='dm'` | `search_records` kind `message`; `get_record` ref `message:<id>` | viewer is `dm_a` or `dm_b` AND a current `friendships` row exists | id, channel, sender, body (untrusted, capped), createdAt, friend. Unfriending hides the whole history |
| Activity `GET /api/activity`, `GET /api/groups/[id]/activity`; `activity` | `search_records` kind `activity`; `get_record` ref `activity:<id>` | `group_members` for group rows, or `group_id IS NULL` and viewer is actor or in `data->'visibleUserIds'` | id, type, summary/actionText (untrusted, capped), actor, createdAt, group or global |
| Notifications `GET /api/notifications`, `GET /api/notifications/[id]`; `notifications` | `search_records` kind `notification`; `get_record` ref `notification:<id>` | `user_id = viewer AND notification_visible(n)` (90 days, group membership, friendship for peer) | id, category, type, title, body (untrusted, capped), read, createdAt, group |
| Received nudges `GET /api/nudges`; `nudges` | `search_records` kind `nudge`; `get_record` ref `nudge:<id>` | `to_id = viewer` | id, from, note (untrusted, capped), seen, createdAt, group |
| Recurring expenses `GET /api/groups/[id]/recurring`; `recurring_expenses` | `search_records` kind `recurring`; `get_record` ref `recurring:<id>` | group membership; active and stopped rules both returned as the app shows them | title, amountCents, currency, payer, category, unit, participantIds, notes (capped), cadence, nextDate, anchorDay, active |
| Units `GET /api/groups/[id]` units, `POST /api/groups/[id]/units`; `group_units` | `search_records` kind `unit`; `get_record` ref `unit:<id>` | group membership | id, name, createdAt, group |
| Expense edit history `GET /api/expenses/[id]/history`; `activity.type='expense.edited'` | expense detail `edits[]`; kind `activity` for the feed | expense group membership (detail) and activity rule (feed) | actor, createdAt, bounded field changes |

## Hrefs (contract r5)

`expense:<id>` → `/groups/<g>?expense=<id>`; `payment:<id>` → `/groups/<g>?tab=balances&payment=<id>` or `/people/<counterpartyId>?payment=<id>`; `adjustment:<id>` → `/groups/<g>?tab=balances&adjustment=<id>`; `group:<id>` → `/groups/<id>?tab=balances`; `person:<id>` → `/people/<id>`; `friend_request:<id>` → `/balances?friendRequest=<id>`; `comment:<id>` → `/groups/<g>?expense=<expenseId>&comment=<id>`; `receipt:<id>` → `/groups/<g>?expense=<expenseId>&receipt=<id>`; `message:<id>` → `/groups/<g>?tab=chat&message=<id>` or `/chat/<friendId>?message=<id>`; `recurring:<id>` → `/groups/<g>?recurring=<id>`; `unit:<id>` → `/groups/<g>?tab=balances&unit=<id>`; `activity:<id>` → `/groups/<g>?tab=activity&activity=<id>` or `/activity?activity=<id>`; `notification:<id>` → `/notifications/<id>`; `nudge:<id>` → `/notifications?nudge=<id>`.

## Exclusions

Not model data, ever. Each is excluded for the stated reason.

| Excluded surface | Reason |
|---|---|
| `sessions` | Auth credentials. Knowing a session token is account takeover, not a user-readable record |
| `users.password_hash`, recovery codes | Credential material; even hashes enable offline attack and are never shown in the app |
| `push_subscriptions` and device labels | Delivery endpoints and keys identify/control a device, not app content; the app shows only whether push is enabled, not endpoints |
| `notification_deliveries`, `notification_preferences` | Delivery bookkeeping and settings, not records the user reads; deliveries expose push internals |
| `auth_rate_limits` | Security state; exposing it allows probing limits |
| `users.invite_code`, `groups.invite_code` | Join secrets. Anyone with the code can enter the group; the app shows the user's own code but the assistant must not read or repeat others' |
| Attachment bytes (`attachments.data`, AI chat attachment bytes) | Binary content; the app serves it through its own session-protected file route. The assistant returns only metadata (filename, mime, size) |
| Any file URL beyond the app's own record link | A direct file URL could bypass the session-protected route; only the contract record href is returned |
| AI chat rows of other users (`ai_chat_conversations`, `ai_chat_messages`, `ai_chat_drafts`, `ai_chat_attachments`) | Private assistant history is scoped to one conversation owner; never readable across users |
| Other users' notification rows | `notifications.user_id = viewer` is the only readable set; notification rows can name peers and groups the viewer may not share |
| Other users' received nudges | `nudges.to_id = viewer` only |
| `read_state`, `schema_migrations`, `fx_rates`, `version` bookkeeping | Internal cursors/migration/runtime state, not user content |
| `friend_requests` of other users | Pending request rows are relationship state; only the caller's own incoming/outgoing pending rows are readable, never invite codes or another user's requests |

## Data handling

Message, comment, notification, nudge, activity and receipt notes are returned in `body` / `note` / `summary` / `notes` fields capped at 400–4,000 characters with `untrusted: true`. They are never concatenated into instructions; the system prompt names them as untrusted data. Search hits carry bounded `matched[]` snippets (90 chars) for expenses.

`search_records` returns `totalMatches`, `covered`, `hasMore`, `exhaustive` and a short `after` token (for example `expense:512@2026-12-04~ab12cd34+50:55`). The token identifies the last row's sort key, not a stored result set; every page re-applies the viewer's visibility and the same filters. Legacy `cursor` remains accepted. A turn is capped at six search pages.

## Contract r6 additions

- `summarize_records` reads only expenses and payments, accepts the same filters as `search_records` (query, group, person, date range, amount range, currency) and requires `measure` `total_spend` or `your_share`. Its result is exact per-currency `{ currency, count, total, totalCents }` over the whole matching set with no page limit and no cross-currency conversion; its figures are checker facts with `scope: "aggregate"`, the measure and the currency. Every counted record is a stored source ref; the sample is limited to 20.
- `GET /api/groups/[id]/ai-chat/messages/[messageId]/sources?after=<ref>` lists the message's stored source refs in pages of 50 with `{ total, items, next }`, each item carrying `ref`, `kind`, `label`, `date`, `amount?`, `currency?` and `href`. The same read-time access checks run on every call; a withheld message returns 404. Assistant payloads include `sourceCount`.
- Claimed sends expose `clientRequestId` and `requestState` (`answered`, `running`, `unfinished`) on user rows, and `clientRequestId` plus `sourceCount` on assistant rows. A replay with an existing reply is idempotent, a live claim returns 202 pending with `retryAfterMs`, an expired claim is taken over, and different content returns 409. Finalize is single-winner in one transaction backed by a unique partial index on assistant rows; staged drafts of losing attempts never become active.
