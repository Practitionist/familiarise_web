-- An organisation's SSO provider may not take the id of a social sign-in button. LinkedIn joins the list;
-- `github` stays, because older accounts can still carry it. Added NOT VALID so no row is scanned under the
-- exclusive lock; the next folder validates it.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "SsoProvider" DROP CONSTRAINT "sso_provider_id_not_reserved";
ALTER TABLE "SsoProvider" ADD CONSTRAINT "sso_provider_id_not_reserved"
  CHECK (lower(btrim("providerId")) NOT IN ('credential', 'facebook', 'github', 'google', 'linkedin', 'sso')) NOT VALID;
COMMIT;
