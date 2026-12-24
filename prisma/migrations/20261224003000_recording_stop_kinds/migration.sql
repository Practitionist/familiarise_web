-- Two more orders the Stream revocation outbox can hold: a recording that must stop, and a start nobody has
-- confirmed yet. Additive; nothing here uses the values.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "StreamRevocationKind" ADD VALUE 'RECORDING_STOP';
ALTER TYPE "StreamRevocationKind" ADD VALUE 'RECORDING_START_CHECK';
COMMIT;
