CREATE TABLE "AssistantOperation" (
  "id" UUID PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "operation_key" UUID NOT NULL,
  "binding" TEXT NOT NULL,
  "tool" TEXT NOT NULL,
  "arguments_hash" TEXT NOT NULL,
  "target_id" BIGINT REFERENCES "Url"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "target_state" TEXT,
  "confirmation_hash" TEXT,
  "expires_at" TIMESTAMPTZ,
  "status" TEXT NOT NULL CHECK ("status" IN ('PREPARED','COMPLETED','EXPIRED')),
  "cache_code" TEXT,
  "cache_cleared" BOOLEAN NOT NULL DEFAULT false,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "completed_at" TIMESTAMPTZ,
  UNIQUE ("user_id","operation_key")
);
CREATE INDEX "assistant_operation_recovery" ON "AssistantOperation"("cache_cleared","status","expires_at");
