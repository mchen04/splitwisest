import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, forbidden, handler, notFound } from "@/lib/api";
import { AuthError, markSessionOwner, requireSessionToken } from "@/lib/auth";
import { sql } from "@/lib/db";
import { CURRENCIES } from "@/lib/fx";
import { VersionToken, versionToken } from "@/lib/versions";

type Ctx = { params: Promise<{ id: string }> };

const PatchBody = z.object({
  title: z.string().trim().min(1, "Title is required").max(120),
  amountCents: z.number().int().positive().max(100_000_000_000),
  currency: z.string().refine((c) => CURRENCIES.includes(c), "Unsupported currency"),
  unitId: z.number().int().positive().nullable().optional(),
  payerId: z.number().int().positive(),
  categoryId: z.number().int().positive().nullable().optional(),
  participantIds: z.array(z.number().int().positive()).min(1, "At least one participant"),
  notes: z.string().max(2000).default(""),
  cadence: z.enum(["weekly", "monthly"]),
  nextDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Invalid date"),
  active: z.boolean().default(true),
  expectedUpdatedAt: VersionToken,
});

type PatchInput = z.infer<typeof PatchBody>;

function memberIdsJson(ids: number[]) {
  return JSON.stringify(ids.map((id) => ({ user_id: id })));
}

export const PATCH = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const parsed = PatchBody.safeParse(await req.json().catch(() => null));
  const id = Number((await params).id);
  const recurringId = Number.isInteger(id) ? id : -1;
  const body: PatchInput | null = parsed.success ? parsed.data : null;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, rows, , updated] = await sql.transaction((tx) => {
    const queries = [
      tx`SELECT u.id, u.username, u.display_name, u.invite_code
        FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
      tx`SELECT r.id, r.group_id, r.unit_id, r.title, g.currency AS group_currency,
        EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = r.group_id AND gm.user_id = ${viewer}) AS is_member
        FROM recurring_expenses r JOIN groups g ON g.id = r.group_id
        WHERE r.id = ${recurringId}`,
      tx`SELECT pg_advisory_xact_lock(group_id::int) FROM recurring_expenses WHERE id = ${recurringId}`,
    ];
    if (body) {
      const effectiveUnitId = body.unitId === undefined ? null : body.unitId;
      queries.push(tx`
      WITH participant_rows AS (
        SELECT x.user_id
        FROM jsonb_to_recordset(${memberIdsJson(body.participantIds)}::jsonb) AS x(user_id bigint)
      ),
      participant_counts AS (
        SELECT count(*) AS total, count(DISTINCT user_id) AS unique_total FROM participant_rows
      ),
      payer_ok AS (
        SELECT EXISTS (SELECT 1 FROM group_members WHERE group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId}) AND user_id = ${body.payerId}) AS ok
      ),
      participants_ok AS (
        SELECT NOT EXISTS (
          SELECT 1 FROM participant_rows pr
          WHERE NOT EXISTS (
            SELECT 1 FROM group_members gm
            WHERE gm.group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId}) AND gm.user_id = pr.user_id
          )
        ) AS ok
      ),
      category_ok AS (
        SELECT (${body.categoryId ?? null}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM categories WHERE id = ${body.categoryId ?? null} AND (owner_id IS NULL OR owner_id = ${viewer})
        )) AS ok
      ),
      unit_ok AS (
        SELECT (${body.unitId === undefined}::boolean OR ${effectiveUnitId}::bigint IS NULL OR EXISTS (
          SELECT 1 FROM group_units WHERE id = ${effectiveUnitId} AND group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId})
        )) AS ok
      ),
      members_ok AS (
        SELECT 1
        WHERE (SELECT total = unique_total FROM participant_counts)
          AND (SELECT ok FROM payer_ok)
          AND (SELECT ok FROM participants_ok)
          AND (SELECT ok FROM category_ok)
          AND (SELECT ok FROM unit_ok)
          AND EXISTS (SELECT 1 FROM group_members WHERE group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId}) AND user_id = ${viewer})
          AND NOT EXISTS (
            SELECT 1
            FROM participant_rows pr
            WHERE NOT EXISTS (
              SELECT 1 FROM group_members gm
              WHERE gm.group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId}) AND gm.user_id = pr.user_id
            )
          )
      ),
      upd AS (
        UPDATE recurring_expenses r SET
          title = ${body.title}, amount_cents = ${body.amountCents},
          currency = CASE WHEN ${body.unitId === undefined}::boolean THEN r.currency ELSE
            CASE WHEN ${body.unitId ?? null}::bigint IS NULL THEN ${body.currency}
              ELSE (SELECT currency FROM groups WHERE id = r.group_id) END END,
          unit_id = CASE WHEN ${body.unitId === undefined}::boolean THEN r.unit_id ELSE ${body.unitId ?? null} END,
          payer_id = ${body.payerId}, category_id = ${body.categoryId ?? null},
          participant_ids = ${body.participantIds}, notes = ${body.notes}, cadence = ${body.cadence},
          next_date = ${body.nextDate},
          anchor_day = CASE
            WHEN r.next_date = ${body.nextDate}::date AND r.cadence = ${body.cadence} THEN r.anchor_day
            ELSE ${Number(body.nextDate.slice(8, 10))}
          END,
          active = ${body.active},
          updated_at = now()
        FROM members_ok
        WHERE r.id = ${recurringId}
          AND to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${body.expectedUpdatedAt}
        RETURNING r.id, r.title, r.amount_cents, r.currency, r.unit_id, r.payer_id, r.category_id,
          r.participant_ids, r.notes, r.cadence, r.next_date, r.anchor_day, r.active,
          to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      ),
      a AS (
        INSERT INTO activity (group_id, actor_id, type, summary, data)
        SELECT r.group_id, ${viewer}, 'recurring.updated',
          (SELECT display_name FROM users WHERE id = ${viewer}) || ' updated the recurring expense "' || ${body.title} || '"', '{}'::jsonb
        FROM upd u JOIN recurring_expenses r ON r.id = u.id
        RETURNING 1
      ),
      stale AS (
        SELECT 1 FROM recurring_expenses
        WHERE id = ${recurringId}
          AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') <> ${body.expectedUpdatedAt}
      )
      SELECT (SELECT count(*) FROM upd)::int AS updated,
        EXISTS(SELECT 1 FROM stale) AS stale,
        (SELECT total <> unique_total FROM participant_counts) AS duplicate_participants,
        (SELECT ok FROM payer_ok) AS payer_ok,
        (SELECT ok FROM participants_ok) AS participants_ok,
        (SELECT ok FROM category_ok) AS category_ok,
        (SELECT ok FROM unit_ok) AS unit_ok,
        (SELECT updated_at FROM upd) AS updated_at,
        (SELECT title FROM upd) AS title,
        (SELECT amount_cents FROM upd) AS amount_cents,
        (SELECT currency FROM upd) AS currency,
        (SELECT unit_id FROM upd) AS unit_id,
        (SELECT payer_id FROM upd) AS payer_id,
        (SELECT display_name FROM users WHERE id = (SELECT payer_id FROM upd)) AS payer_name,
        (SELECT name FROM group_units WHERE id = (SELECT unit_id FROM upd)) AS unit_name,
        (SELECT category_id FROM upd) AS category_id,
        (SELECT name FROM categories WHERE id = (SELECT category_id FROM upd)) AS category_name,
        (SELECT participant_ids FROM upd) AS participant_ids,
        (SELECT notes FROM upd) AS notes,
        (SELECT cadence FROM upd) AS cadence,
        (SELECT next_date FROM upd) AS next_date,
        (SELECT anchor_day FROM upd) AS anchor_day,
        (SELECT active FROM upd) AS active`);
    }
    return queries;
  });
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(id)) notFound();
  const row = rows[0];
  if (!row) notFound();
  if (!row.is_member) forbidden("You are not a member of this group");
  if (!parsed.success) throw parsed.error;
  if (Number(updated?.[0]?.updated ?? 0) === 0 && updated?.[0]?.duplicate_participants) {
    badRequest("Duplicate participants");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0 && !updated?.[0]?.payer_ok) {
    badRequest("Payer must be a group member");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0 && !updated?.[0]?.participants_ok) {
    badRequest("All participants must be group members");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0 && !updated?.[0]?.category_ok) {
    badRequest("Unknown category");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0 && !updated?.[0]?.unit_ok) {
    badRequest("Unknown unit for this group");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0 && updated?.[0]?.stale) {
    badRequest("Recurring expense changed, refresh and try again");
  }
  if (Number(updated?.[0]?.updated ?? 0) === 0) badRequest("Payer and participants must be group members");
  const saved = updated[0];
  const updatedAt = versionToken(saved.updated_at);
  const recurring = {
    id: recurringId,
    title: saved.title,
    amountCents: Number(saved.amount_cents),
    currency: saved.currency,
    unitId: saved.unit_id === null ? null : Number(saved.unit_id),
    unitName: saved.unit_name ?? null,
    payerId: Number(saved.payer_id),
    payerName: saved.payer_name,
    categoryId: saved.category_id ? Number(saved.category_id) : null,
    categoryName: saved.category_name ?? null,
    participantIds: (saved.participant_ids as number[]).map(Number),
    notes: saved.notes,
    cadence: saved.cadence,
    nextDate: saved.next_date,
    anchorDay: saved.anchor_day ? Number(saved.anchor_day) : null,
    active: saved.active,
    updatedAt,
  };
  return NextResponse.json({ ok: true, updatedAt, recurring });
});

export const DELETE = handler(async (req: NextRequest, { params }: Ctx) => {
  const token = await requireSessionToken();
  const id = Number((await params).id);
  const recurringId = Number.isInteger(id) ? id : -1;
  const parsedVersion = VersionToken.safeParse(req.nextUrl.searchParams.get("expectedUpdatedAt") ?? "");
  const expectedUpdatedAt = parsedVersion.success ? parsedVersion.data : "";
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, rows, , stopped] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`SELECT r.id, r.group_id, r.title,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = r.group_id AND gm.user_id = ${viewer}) AS is_member
      FROM recurring_expenses r WHERE r.id = ${recurringId}`,
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM recurring_expenses WHERE id = ${recurringId}`,
    tx`
    WITH upd AS (
      UPDATE recurring_expenses SET active = false, updated_at = now()
      WHERE id = ${recurringId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') = ${expectedUpdatedAt}
        AND EXISTS (SELECT 1 FROM group_members WHERE group_id = (SELECT group_id FROM recurring_expenses WHERE id = ${recurringId}) AND user_id = ${viewer})
      RETURNING id, group_id, title
    ),
    a AS (
      INSERT INTO activity (group_id, actor_id, type, summary, data)
      SELECT upd.group_id, ${viewer}, 'recurring.stopped',
        (SELECT display_name FROM users WHERE id = ${viewer}) || ' stopped the recurring expense "' || upd.title || '"', '{}'::jsonb
      FROM upd
      RETURNING 1
    ),
    stale AS (
      SELECT 1 FROM recurring_expenses
      WHERE id = ${recurringId}
        AND to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') <> ${expectedUpdatedAt}
    )
    SELECT (SELECT count(*) FROM upd)::int AS updated,
      EXISTS(SELECT 1 FROM stale) AS stale`,
  ]);
  const user = users[0];
  if (!user) throw new AuthError();
  await markSessionOwner(Number(user.id));
  if (!Number.isInteger(id)) notFound();
  const row = rows[0];
  if (!row) notFound();
  if (!row.is_member) forbidden("You are not a member of this group");
  if (!parsedVersion.success) throw parsedVersion.error;
  if (Number(stopped?.[0]?.updated ?? 0) === 0 && stopped?.[0]?.stale) {
    badRequest("Recurring expense changed, refresh and try again");
  }
  if (Number(stopped?.[0]?.updated ?? 0) === 0) badRequest("You must be a group member to update recurring expenses");
  return NextResponse.json({ ok: true });
});
