-- A paid digital product costs at least 99 rupees. Price history keeps its older, lower check: it records past prices.
-- The next folder validates the check added NOT VALID here.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "DigitalProduct" DROP CONSTRAINT IF EXISTS "digital_product_price_free_or_min_paid";
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "digital_product_price_free_or_min_paid"
  CHECK ("pricePaise" = 0 OR "pricePaise" >= 9900) NOT VALID;

COMMIT;
