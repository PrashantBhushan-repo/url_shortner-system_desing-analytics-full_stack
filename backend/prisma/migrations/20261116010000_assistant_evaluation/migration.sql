-- Offline quality evaluation of saved assistant answers.
-- One row per (answer, evaluator version): re-running an evaluator is a no-op.
-- message_id is SET NULL when the thread expires so aggregate quality signal
-- survives retention; rows hold scores, check results and routing metadata only
-- (never question or answer text).
-- Rollback: DROP TABLE "AssistantEvaluation"; DROP INDEX "assistant_message_answer_created";
CREATE TABLE "AssistantEvaluation" (
  "id" BIGSERIAL PRIMARY KEY,
  "message_id" BIGINT REFERENCES "AssistantMessage"("id") ON DELETE SET NULL,
  "evaluator" TEXT NOT NULL CHECK ("evaluator" ~ '^[a-z0-9][a-z0-9.-]{2,39}$'),
  "status" TEXT NOT NULL CHECK ("status" IN ('PASS', 'FAIL', 'ERROR')),
  "score" REAL CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 1)),
  "checks" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "tags" TEXT[] NOT NULL DEFAULT '{}',
  "answer_code" TEXT,
  "answer_outcome" TEXT,
  "answer_tool" TEXT,
  -- LLM-judge fields (null for deterministic evaluators).
  "scores" JSONB,
  "model" TEXT,
  "prompt_version" TEXT,
  "cost_micros" BIGINT,
  "explanation" TEXT CHECK ("explanation" IS NULL OR char_length("explanation") <= 400),
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX "assistant_evaluation_message_evaluator" ON "AssistantEvaluation"("message_id", "evaluator");
CREATE INDEX "assistant_evaluation_recent" ON "AssistantEvaluation"("evaluator", "created_at" DESC);
-- Lets the scan find recent unevaluated answers without reading every message.
CREATE INDEX "assistant_message_answer_created" ON "AssistantMessage"("created_at");
