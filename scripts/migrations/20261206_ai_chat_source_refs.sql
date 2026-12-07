BEGIN;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS source_refs JSONB;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS evidence_refs JSONB;
ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS source_refs JSONB;
ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS replaced_draft_id BIGINT REFERENCES ai_chat_drafts(id) ON DELETE SET NULL;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS ledger_check JSONB;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS app_event JSONB;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS proposal_draft_id BIGINT;
ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS proposal JSONB;
ALTER TABLE ai_chat_compactions ADD COLUMN IF NOT EXISTS source_refs JSONB;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS client_request_id UUID;
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_messages_client_request_idx
  ON ai_chat_messages (conversation_id, client_request_id)
  WHERE role = 'user' AND client_request_id IS NOT NULL;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS attempt_token UUID;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_messages_attempt_reply_idx
  ON ai_chat_messages (conversation_id, client_request_id)
  WHERE role = 'assistant' AND client_request_id IS NOT NULL;
ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS attempt_token UUID;
ALTER TABLE ai_chat_drafts ADD COLUMN IF NOT EXISTS receipt_message_id BIGINT REFERENCES ai_chat_messages(id) ON DELETE SET NULL;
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
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'ai_chat_messages' AND c.conname = 'ai_chat_messages_status_check'
      AND pg_get_constraintdef(c.oid) LIKE '%mismatch%'
  ) THEN
    ALTER TABLE ai_chat_messages DROP CONSTRAINT IF EXISTS ai_chat_messages_status_check;
    ALTER TABLE ai_chat_messages ADD CONSTRAINT ai_chat_messages_status_check CHECK (status IN ('complete', 'error', 'mismatch'));
  END IF;
END $$;
INSERT INTO schema_migrations (name) VALUES ('20261206_ai_chat_source_refs') ON CONFLICT DO NOTHING;
COMMIT;
