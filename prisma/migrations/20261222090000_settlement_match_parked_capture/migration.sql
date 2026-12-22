-- A settlement line can match a parked capture or one of its refunds.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TYPE "GatewaySettlementMatchKind" ADD VALUE 'PARKED_CAPTURE' BEFORE 'NONE';
ALTER TYPE "GatewaySettlementMatchKind" ADD VALUE 'PARKED_CAPTURE_REFUND' BEFORE 'NONE';

COMMIT;
