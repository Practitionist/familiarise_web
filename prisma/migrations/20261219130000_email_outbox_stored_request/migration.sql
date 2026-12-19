-- Each outbox row keeps the headers and tags it sent to Resend, so a retry sends the same request.
-- Two nullable columns without a default: a catalogue change, no table rewrite. Additive.

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "EmailOutbox" ADD COLUMN "headers" JSONB,
ADD COLUMN "tags" JSONB;

COMMIT;
