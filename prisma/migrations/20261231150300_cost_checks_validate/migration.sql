-- Validates the checks the folders before this one added NOT VALID.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "WebinarPlan" VALIDATE CONSTRAINT "webinar_plan_min_seats_range";
ALTER TABLE "ClassPlan" VALIDATE CONSTRAINT "class_plan_min_seats_range";
ALTER TABLE "DigitalProduct" VALIDATE CONSTRAINT "digital_product_price_free_or_min_paid";

COMMIT;
