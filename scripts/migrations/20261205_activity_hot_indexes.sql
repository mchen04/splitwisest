CREATE INDEX IF NOT EXISTS activity_expense_edited_idx
  ON activity ((data->>'expenseId'), id DESC)
  WHERE type = 'expense.edited';

CREATE INDEX IF NOT EXISTS activity_group_balance_idx
  ON activity (group_id, id DESC)
  WHERE type IN ('group_balance.added', 'group_balance.edited', 'group_balance.deleted');

INSERT INTO schema_migrations (name)
VALUES ('20261205_activity_hot_indexes')
ON CONFLICT DO NOTHING;
