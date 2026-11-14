-- Basic analytics: redirect status and server-side redirect time per click.
ALTER TABLE "Click"
  ADD COLUMN "redirect_status" INTEGER CHECK ("redirect_status" BETWEEN 100 AND 599),
  ADD COLUMN "redirect_ms" INTEGER CHECK ("redirect_ms" BETWEEN 0 AND 600000);

-- Per-link opt-out of all tracking. Advanced analytics keeps using engagement_enabled.
ALTER TABLE "Url" ADD COLUMN "tracking_disabled" BOOLEAN NOT NULL DEFAULT false;

-- A website a customer has proven they control. Reused by every short link whose
-- destination is on that domain (www and apex are treated as one site).
CREATE TABLE "ConnectedSite" (
  "id" BIGSERIAL PRIMARY KEY,
  "user_id" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
  "domain" TEXT NOT NULL,
  "site_key" TEXT NOT NULL UNIQUE,
  "verification_token" TEXT NOT NULL,
  "verified" BOOLEAN NOT NULL DEFAULT false,
  "verified_at" TIMESTAMP(3),
  "install_method" TEXT NOT NULL DEFAULT 'snippet',
  "last_seen_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ConnectedSite_install_method_check" CHECK ("install_method" IN ('snippet','wordpress','gtm'))
);
CREATE UNIQUE INDEX "ConnectedSite_user_id_domain_key" ON "ConnectedSite"("user_id", "domain");

-- Engagement rows record which connected site they were collected for.
ALTER TABLE "EngagementView" ADD COLUMN "site_id" BIGINT REFERENCES "ConnectedSite"("id") ON DELETE SET NULL;
