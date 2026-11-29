WITH names AS (SELECT 'Split' || 'Wisest' AS old_name, 'Splitsies' AS new_name)
UPDATE activity a
SET summary = left(a.summary, length(a.summary) - length(n.old_name)) || n.new_name,
  data = CASE WHEN a.data->>'actionText' = 'joined ' || n.old_name
    THEN jsonb_set(a.data, '{actionText}', to_jsonb('joined ' || n.new_name)) ELSE a.data END
FROM names n
WHERE a.type = 'user.joined' AND right(a.summary, length(n.old_name) + 8) = ' joined ' || n.old_name;

WITH names AS (SELECT 'Split' || 'Wisest' AS old_name, 'Splitsies' AS new_name)
UPDATE activity a
SET summary = n.new_name || substr(a.summary, length(n.old_name) + 1)
FROM names n
WHERE a.type IN ('expense.recurring', 'recurring.paused') AND left(a.summary, length(n.old_name) + 1) = n.old_name || ' ';

WITH names AS (SELECT 'Split' || 'Wisest' AS old_name, 'Splitsies' AS new_name)
UPDATE notifications t
SET title = 'Your friend joined ' || n.new_name,
  body = CASE WHEN right(t.body, length(n.old_name) + 8) = ' joined ' || n.old_name
    THEN left(t.body, length(t.body) - length(n.old_name)) || n.new_name ELSE t.body END
FROM names n
WHERE t.type = 'user.joined' AND t.title = 'Your friend joined ' || n.old_name;

WITH names AS (SELECT 'Split' || 'Wisest' AS old_name, 'Splitsies' AS new_name)
UPDATE notifications t
SET body = n.new_name || substr(t.body, length(n.old_name) + 1)
FROM names n
WHERE t.type IN ('expense.recurring', 'recurring.paused') AND left(t.body, length(n.old_name) + 1) = n.old_name || ' ';
