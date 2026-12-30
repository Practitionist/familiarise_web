BEGIN;
SET LOCAL lock_timeout = '3s';
-- Sign-in keeps no ID token; the column stays until a later release drops it.
UPDATE "Account" SET "idToken" = NULL WHERE "idToken" IS NOT NULL;
COMMIT;
