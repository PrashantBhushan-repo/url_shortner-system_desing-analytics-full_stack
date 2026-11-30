-- A6 (docs/assistant/IMPROVEMENT_PLAN.md): prompt-cache hits reported by Gemini (cachedContentTokenCount),
-- a subset of input_tokens. Nullable: rows settled before this column existed stay NULL.
ALTER TABLE "AssistantUsageCall" ADD COLUMN "cached_tokens" BIGINT;
