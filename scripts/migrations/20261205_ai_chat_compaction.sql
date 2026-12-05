BEGIN;
ALTER TABLE ai_chat_messages ADD COLUMN IF NOT EXISTS evidence_links JSONB;

CREATE TABLE IF NOT EXISTS ai_chat_compactions (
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
);

CREATE INDEX IF NOT EXISTS ai_chat_compactions_conv_latest_idx
  ON ai_chat_compactions (conversation_id, version DESC);

INSERT INTO schema_migrations (name) VALUES ('20261205_ai_chat_compaction') ON CONFLICT DO NOTHING;
COMMIT;
