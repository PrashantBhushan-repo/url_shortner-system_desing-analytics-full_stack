-- User feedback on saved assistant answers (thumbs + optional reason/comment).
-- One vote per user per answer; re-submitting changes that vote (idempotent).
-- message_id is SET NULL when the thread is purged so aggregate signal survives
-- retention; the snapshot holds only allow-listed routing metadata, never text.
-- Rollback: DROP TABLE "AssistantFeedback";
CREATE TABLE "AssistantFeedback" (
  "id" BIGSERIAL PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "message_id" BIGINT REFERENCES "AssistantMessage"("id") ON DELETE SET NULL,
  "rating" TEXT NOT NULL CHECK ("rating" IN ('up', 'down')),
  "reason" TEXT CHECK ("reason" IN ('incorrect','incomplete','irrelevant','outdated','missing_feature','tool_failure','poor_explanation','other')),
  "comment" TEXT CHECK (char_length("comment") <= 500),
  "snapshot" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ("reason" IS NULL OR "rating" = 'down')
);
CREATE UNIQUE INDEX "assistant_feedback_user_message" ON "AssistantFeedback"("user_id", "message_id");
CREATE INDEX "assistant_feedback_recent" ON "AssistantFeedback"("created_at" DESC);
CREATE INDEX "assistant_feedback_rate" ON "AssistantFeedback"("user_id", "updated_at" DESC);
