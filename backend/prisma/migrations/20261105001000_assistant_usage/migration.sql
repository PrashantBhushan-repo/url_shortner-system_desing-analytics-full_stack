CREATE TABLE "AssistantUsageDay" (
  "key" TEXT PRIMARY KEY,
  "tokens" BIGINT NOT NULL DEFAULT 0 CHECK ("tokens">=0),
  "cost_micros" BIGINT NOT NULL DEFAULT 0 CHECK ("cost_micros">=0)
);
CREATE TABLE "AssistantUsageCall" (
  "id" UUID PRIMARY KEY,
  "request_id" UUID NOT NULL,
  "actor_hash" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('embedding','generation')),
  "model" TEXT NOT NULL,
  "pricing_hash" TEXT NOT NULL,
  "input_rate" BIGINT NOT NULL,
  "output_rate" BIGINT NOT NULL,
  "global_bucket" TEXT NOT NULL,
  "actor_bucket" TEXT NOT NULL,
  "reserved_tokens" BIGINT NOT NULL,
  "reserved_cost" BIGINT NOT NULL,
  "input_tokens" BIGINT,
  "output_tokens" BIGINT,
  "thinking_tokens" BIGINT,
  "actual_tokens" BIGINT,
  "actual_cost" BIGINT,
  "status" TEXT NOT NULL CHECK ("status" IN ('RESERVED','SETTLED','UNKNOWN')),
  "dispatched" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "finished_at" TIMESTAMPTZ
);
CREATE INDEX "assistant_usage_request" ON "AssistantUsageCall"("request_id","actor_hash");
