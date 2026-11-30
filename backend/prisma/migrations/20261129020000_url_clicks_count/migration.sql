-- Stored click count per link (performance report: Stage 5, C14, finding F31).
-- "My links" counted every link's clicks from "Click" on each request: for a 46,549-link account that kept the
-- database at 100% CPU with 10 users. The worker now adds each committed batch's clicks to "clicks_count" in the
-- same transaction as the click rows (worker/clickBatcher.js), so the stored number always equals COUNT(*) of the
-- link's rows in "Click" (bots included, as before).
--
-- Production note: run with the click worker stopped (clicks wait safely in the queue), so no click is committed
-- between the count below and the column going live.
ALTER TABLE "Url" ADD COLUMN "clicks_count" BIGINT NOT NULL DEFAULT 0;

UPDATE "Url" u
SET "clicks_count" = c.n
FROM (SELECT "url_id", COUNT(*) AS n FROM "Click" GROUP BY "url_id") c
WHERE u."id" = c."url_id";
