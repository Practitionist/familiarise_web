-- Validates what the folder before added NOT VALID; VALIDATE takes a lock that lets reads and writes continue.
-- The app generates provider ids that start with `oidc-`, so no existing row can break the rule.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "SsoProvider" VALIDATE CONSTRAINT "sso_provider_id_not_reserved";
COMMIT;
