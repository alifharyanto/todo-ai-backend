-- 003_chat_messages.sql: Tabel percakapan (conversations) dan pesan (messages)

CREATE TABLE IF NOT EXISTS conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT,
  title_locked BOOLEAN NOT NULL DEFAULT FALSE,
  pinned_at TIMESTAMPTZ,
  mode TEXT NOT NULL DEFAULT 'general' CHECK (mode IN ('general', 'todo_planner', 'curhat')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE conversations
  ALTER COLUMN title DROP NOT NULL;

ALTER TABLE conversations
  ALTER COLUMN title DROP DEFAULT;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS title_locked BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_user_last_msg
  ON conversations (user_id, last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_user_pinned_last_msg
  ON conversations (user_id, pinned_at DESC NULLS LAST, last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL DEFAULT '',
  attachments JSONB,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created
  ON messages (conversation_id, created_at);
