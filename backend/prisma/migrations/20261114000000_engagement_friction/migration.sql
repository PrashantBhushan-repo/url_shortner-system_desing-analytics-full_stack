-- Visitor friction signals for destination engagement: page load time, JS
-- errors, broken resources, rage clicks and dead clicks per page view.
ALTER TABLE "EngagementView"
  ADD COLUMN "load_ms" INTEGER CHECK ("load_ms" BETWEEN 0 AND 120000),
  ADD COLUMN "error_count" INTEGER NOT NULL DEFAULT 0 CHECK ("error_count" >= 0),
  ADD COLUMN "rage_clicks" INTEGER NOT NULL DEFAULT 0 CHECK ("rage_clicks" >= 0),
  ADD COLUMN "dead_clicks" INTEGER NOT NULL DEFAULT 0 CHECK ("dead_clicks" >= 0),
  ADD COLUMN "issues" JSONB NOT NULL DEFAULT '[]';
