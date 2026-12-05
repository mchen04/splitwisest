BEGIN;
ALTER TABLE groups ADD COLUMN IF NOT EXISTS ai_expense_chat_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS ai_chat_conversations (
  id BIGSERIAL PRIMARY KEY,
  group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (group_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_conversations_group_user_idx
  ON ai_chat_conversations (group_id, user_id);

CREATE TABLE IF NOT EXISTS ai_chat_messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete', 'error')),
  router_meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_chat_messages_conversation_idx
  ON ai_chat_messages (conversation_id, id);

CREATE TABLE IF NOT EXISTS ai_chat_attachments (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
  message_id BIGINT REFERENCES ai_chat_messages(id) ON DELETE CASCADE,
  group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp', 'image/gif')),
  size_bytes INT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3145728),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_chat_attachments_conversation_idx
  ON ai_chat_attachments (conversation_id, message_id);

CREATE TABLE IF NOT EXISTS ai_chat_drafts (
  id BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES ai_chat_conversations(id) ON DELETE CASCADE,
  group_id BIGINT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('draft', 'confirmed', 'cancelled')),
  draft_json JSONB NOT NULL,
  confirm_request_id UUID,
  confirmed_expense_id BIGINT REFERENCES expenses(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_drafts_one_active_idx
  ON ai_chat_drafts (conversation_id) WHERE state = 'draft';
CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_drafts_confirm_req_idx
  ON ai_chat_drafts (conversation_id, confirm_request_id) WHERE confirm_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_chat_drafts_conversation_idx
  ON ai_chat_drafts (conversation_id, id);

INSERT INTO schema_migrations (name) VALUES ('20261205_ai_expense_chat') ON CONFLICT DO NOTHING;
COMMIT;
