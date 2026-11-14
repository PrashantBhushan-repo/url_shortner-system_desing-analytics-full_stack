ALTER TABLE "Url" ADD COLUMN "engagement_enabled" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "EngagementView" (
  "id" TEXT PRIMARY KEY,
  "url_id" BIGINT NOT NULL REFERENCES "Url"("id") ON DELETE CASCADE,
  "session_id" TEXT NOT NULL,
  "origin" TEXT NOT NULL,
  "page" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL DEFAULT 0,
  "active_ms" INTEGER NOT NULL DEFAULT 0 CHECK (active_ms BETWEEN 0 AND 1800000),
  "scroll_depth" INTEGER NOT NULL DEFAULT 0 CHECK (scroll_depth BETWEEN 0 AND 100),
  "sections" JSONB NOT NULL DEFAULT '[]',
  "goals" JSONB NOT NULL DEFAULT '[]',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "EngagementView_url_id_created_at_idx" ON "EngagementView"("url_id", "created_at");
CREATE INDEX "EngagementView_session_id_idx" ON "EngagementView"("session_id");
