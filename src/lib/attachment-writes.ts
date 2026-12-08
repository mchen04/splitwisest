import { sql } from "./db";
import { forbidden, notFound } from "./api";
import { AuthError, markSessionOwner } from "./auth";

export async function insertExpenseAttachment({
  expenseId,
  userId,
  filename,
  mime,
  data,
}: {
  expenseId: number;
  userId: number;
  filename: string;
  mime: string;
  data: Buffer;
}): Promise<number | null> {
  const [, rows] = await sql.transaction((tx) => [
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM expenses WHERE id = ${expenseId}`,
    tx`
    WITH accessible_expense AS (
      SELECT e.id, e.group_id
      FROM expenses e
      WHERE e.id = ${expenseId}
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = e.group_id AND user_id = ${userId}
        )
    ), inserted AS (
      INSERT INTO attachments (expense_id, filename, mime, data)
      SELECT id, ${filename}, ${mime}, ${data}
      FROM accessible_expense
      RETURNING id
    ), activity_row AS (
      INSERT INTO activity(group_id, actor_id, type, summary, data)
      SELECT e.group_id, ${userId}, 'expense.receipt_added', u.display_name || ' added a receipt',
        jsonb_build_object('expenseId', e.id, 'actionText', 'added a receipt')
      FROM accessible_expense e, inserted, users u WHERE u.id = ${userId}
      RETURNING id
    ) SELECT id FROM inserted`,
  ]);
  return rows[0] ? Number(rows[0].id) : null;
}

export async function insertExpenseAttachmentForViewer({
  token,
  rawExpenseId,
  filename,
  mime,
  data,
}: {
  token: string;
  rawExpenseId: string;
  filename: string;
  mime: string;
  data: Buffer;
}): Promise<number> {
  const parsed = Number(rawExpenseId);
  const expenseId = Number.isInteger(parsed) ? parsed : -1;
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [rows, , inserted] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code,
      e.id AS expense_id, e.group_id,
      EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = e.group_id AND gm.user_id = u.id) AS is_member
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id
      LEFT JOIN expenses e ON e.id = ${expenseId}`,
    tx`SELECT pg_advisory_xact_lock(group_id::int) FROM expenses WHERE id = ${expenseId}`,
    tx`
    WITH accessible_expense AS (
      SELECT e.id, e.group_id
      FROM expenses e
      WHERE e.id = ${expenseId}
        AND EXISTS (
          SELECT 1 FROM group_members
          WHERE group_id = e.group_id AND user_id = ${viewer}
        )
    ), inserted AS (
      INSERT INTO attachments (expense_id, filename, mime, data)
      SELECT id, ${filename}, ${mime}, ${data}
      FROM accessible_expense
      RETURNING id
    ), activity_row AS (
      INSERT INTO activity(group_id, actor_id, type, summary, data)
      SELECT e.group_id, ${viewer}, 'expense.receipt_added', u.display_name || ' added a receipt',
        jsonb_build_object('expenseId', e.id, 'actionText', 'added a receipt')
      FROM accessible_expense e, inserted, users u WHERE u.id = ${viewer}
      RETURNING id
    ) SELECT id FROM inserted`,
  ]);
  const row = rows[0];
  if (!row) throw new AuthError();
  await markSessionOwner(Number(row.id));
  if (row.expense_id === null || row.expense_id === undefined) notFound("Expense not found");
  if (!row.is_member) forbidden();
  if (!inserted[0]) forbidden();
  return Number(inserted[0].id);
}

export async function deleteExpenseAttachment(
  attachmentId: number,
  userId: number
): Promise<"deleted" | "forbidden" | "not-found"> {
  const [, rows] = await sql.transaction((tx) => [
    tx`
    SELECT pg_advisory_xact_lock(e.group_id::int)
    FROM attachments a
    JOIN expenses e ON e.id = a.expense_id
    WHERE a.id = ${attachmentId}`,
    tx`
    WITH attachment_row AS (
      SELECT a.id, e.group_id, e.id AS expense_id
      FROM attachments a
      JOIN expenses e ON e.id = a.expense_id
      WHERE a.id = ${attachmentId}
    ),
    authorized AS (
      SELECT id
      FROM attachment_row
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = attachment_row.group_id AND user_id = ${userId}
      )
    ),
    deleted AS (
      DELETE FROM attachments a
      USING authorized
      WHERE a.id = authorized.id
      RETURNING a.id
    ), activity_row AS (
      INSERT INTO activity(group_id, actor_id, type, summary, data)
      SELECT ar.group_id, ${userId}, 'expense.receipt_removed', u.display_name || ' removed a receipt',
        jsonb_build_object('expenseId', ar.expense_id, 'actionText', 'removed a receipt')
      FROM attachment_row ar, deleted, users u WHERE u.id = ${userId}
      RETURNING id
    )
    SELECT
      EXISTS (SELECT 1 FROM attachment_row) AS existed,
      EXISTS (SELECT 1 FROM deleted) AS deleted`,
  ]);
  if (!rows[0]?.existed) return "not-found";
  return rows[0].deleted ? "deleted" : "forbidden";
}

export async function deleteExpenseAttachmentForViewer(
  token: string,
  attachmentId: number
): Promise<"deleted" | "forbidden" | "not-found" | "unauthenticated"> {
  const viewer = sql`(SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ${token} AND s.expires_at > now() AND u.deleted_at IS NULL)`;
  const [users, , rows] = await sql.transaction((tx) => [
    tx`SELECT u.id, u.username, u.display_name, u.invite_code
      FROM (${viewer}) v JOIN users u ON u.id = v.user_id`,
    tx`
    SELECT pg_advisory_xact_lock(e.group_id::int)
    FROM attachments a
    JOIN expenses e ON e.id = a.expense_id
    WHERE a.id = ${attachmentId}`,
    tx`
    WITH attachment_row AS (
      SELECT a.id, e.group_id, e.id AS expense_id
      FROM attachments a
      JOIN expenses e ON e.id = a.expense_id
      WHERE a.id = ${attachmentId}
    ),
    authorized AS (
      SELECT id
      FROM attachment_row
      WHERE EXISTS (
        SELECT 1 FROM group_members
        WHERE group_id = attachment_row.group_id AND user_id = ${viewer}
      )
    ),
    deleted AS (
      DELETE FROM attachments a
      USING authorized
      WHERE a.id = authorized.id
      RETURNING a.id
    ), activity_row AS (
      INSERT INTO activity(group_id, actor_id, type, summary, data)
      SELECT ar.group_id, ${viewer}, 'expense.receipt_removed', u.display_name || ' removed a receipt',
        jsonb_build_object('expenseId', ar.expense_id, 'actionText', 'removed a receipt')
      FROM attachment_row ar, deleted, users u WHERE u.id = ${viewer}
      RETURNING id
    )
    SELECT
      EXISTS (SELECT 1 FROM attachment_row) AS existed,
      EXISTS (SELECT 1 FROM authorized) AS authorized,
      EXISTS (SELECT 1 FROM deleted) AS deleted`,
  ]);
  const user = users[0];
  if (!user) return "unauthenticated";
  await markSessionOwner(Number(user.id));
  if (!rows[0]?.existed) return "not-found";
  return rows[0].deleted ? "deleted" : "forbidden";
}
