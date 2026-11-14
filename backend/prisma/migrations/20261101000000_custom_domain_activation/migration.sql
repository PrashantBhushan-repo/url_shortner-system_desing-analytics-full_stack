ALTER TABLE "CustomDomain"
  ADD COLUMN "verification_method" TEXT,
  ADD COLUMN "tls_ready" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "tls_checked_at" TIMESTAMP(3),
  ADD COLUMN "tls_error" TEXT;
-- Existing simulated verifications have no proof method and are not activated.
