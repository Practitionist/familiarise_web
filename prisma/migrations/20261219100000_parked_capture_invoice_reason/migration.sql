-- An org-invoice capture that settles no invoice is parked with its own reason, so its refund finds it.

BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TYPE "ParkedCaptureReason" ADD VALUE 'INVOICE_UNSETTLED';
COMMIT;
