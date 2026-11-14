-- Saved assistant conversations ("threads") for signed-in users.
-- A thread expires `retention` after its last activity (sliding); expired rows
-- are hidden immediately and deleted by the periodic purge.
CREATE TABLE "AssistantThread" (
  "id" UUID PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "title" TEXT NOT NULL CHECK (char_length("title") BETWEEN 1 AND 120),
  "message_count" INTEGER NOT NULL DEFAULT 0 CHECK ("message_count" >= 0),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "expires_at" TIMESTAMPTZ NOT NULL
);
CREATE INDEX "assistant_thread_user_recent" ON "AssistantThread"("user_id", "updated_at" DESC);
CREATE INDEX "assistant_thread_expiry" ON "AssistantThread"("expires_at");

CREATE TABLE "AssistantMessage" (
  "id" BIGSERIAL PRIMARY KEY,
  "thread_id" UUID NOT NULL REFERENCES "AssistantThread"("id") ON DELETE CASCADE,
  "role" TEXT NOT NULL CHECK ("role" IN ('user', 'assistant')),
  "content" TEXT NOT NULL CHECK (char_length("content") BETWEEN 1 AND 10000),
  -- Display metadata only (code, outcome, tool, sources, suggestions). Never
  -- raw tool data, confirmation tokens or provider payloads.
  "meta" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX "assistant_message_thread" ON "AssistantMessage"("thread_id", "id");
