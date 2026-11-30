-- Covering index for the analytics queries (performance report: Stage 3, finding F29).
--
-- Clicks are stored in arrival order, so one link's clicks are scattered across the whole Click table. Every
-- analytics query found them with ("url_id", "clicked_at") and then fetched each row from a different 8 KB page:
-- for the busiest test link, 477,773 rows -> 479,612 pages (~3.2 GB from disk), 70 s.
-- This index keeps the same keys plus every column the analytics endpoints read (INCLUDE), so Postgres can answer
-- them from the index alone (index-only scan): one link's clicks lie side by side, read as one sorted stretch.
--
-- It replaces the plain "Click_url_id_clicked_at_idx" (same name, same keys), so lookups that used it still work.
-- Columns: overview (visitor_id, is_bot, is_qr_scan; recent clicks: country, device_type), timeseries (visitor_id,
-- is_bot), geo (country, city), devices (device_type, browser, operating_system), referrers (referer_host, country,
-- utm_source).
--
-- Production note: building this locks writes to "Click" while it runs (about a minute per few million rows). On a
-- large live table, run it by hand first with CREATE INDEX CONCURRENTLY under a temporary name, then swap names.
DROP INDEX IF EXISTS "Click_url_id_clicked_at_idx";
CREATE INDEX "Click_url_id_clicked_at_idx" ON "Click" ("url_id", "clicked_at")
  INCLUDE ("visitor_id", "is_bot", "is_qr_scan", "country", "city", "device_type", "browser", "operating_system", "referer_host", "utm_source");
