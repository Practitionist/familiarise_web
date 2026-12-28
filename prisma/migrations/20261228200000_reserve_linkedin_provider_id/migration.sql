-- An organisation's SSO provider may not take the id of a social sign-in button. LinkedIn joins the list;
-- `github` stays, because older accounts can still carry it. The table holds a handful of rows, and the
-- app generates ids that start with `oidc-`, so no existing row can break the new rule.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "SsoProvider" DROP CONSTRAINT "sso_provider_id_not_reserved";
ALTER TABLE "SsoProvider" ADD CONSTRAINT "sso_provider_id_not_reserved"
  CHECK (lower(btrim("providerId")) NOT IN ('credential', 'facebook', 'github', 'google', 'linkedin', 'sso'));
COMMIT;
