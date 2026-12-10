-- Digital products, assets, prices, purchases and reviews.
BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE UNIQUE INDEX IF NOT EXISTS "digital_product_purchase_succeeded_key"
  ON "DigitalProductPurchase" ("productId", "buyerId")
  WHERE "status" = 'SUCCEEDED';
ALTER TABLE "DigitalProduct" DROP CONSTRAINT IF EXISTS "digital_product_price_free_or_min_paid";
ALTER TABLE "DigitalProduct" ADD CONSTRAINT "digital_product_price_free_or_min_paid"
  CHECK ("pricePaise" = 0 OR "pricePaise" >= 100);
ALTER TABLE "DigitalProduct"
  DROP CONSTRAINT IF EXISTS "digital_product_single_owner",
  ADD CONSTRAINT "digital_product_single_owner"
    CHECK (num_nonnulls("consultantProfileId", "organizationId") = 1) NOT VALID;
ALTER TABLE "DigitalProduct" VALIDATE CONSTRAINT "digital_product_single_owner";
ALTER TABLE "DigitalProduct"
  DROP CONSTRAINT IF EXISTS "digital_product_org_visibility",
  ADD CONSTRAINT "digital_product_org_visibility"
    CHECK ("organizationId" IS NOT NULL OR "visibility" = 'PUBLIC') NOT VALID;
ALTER TABLE "DigitalProduct" VALIDATE CONSTRAINT "digital_product_org_visibility";
ALTER TABLE "DigitalProductPurchase" DROP CONSTRAINT IF EXISTS "digital_product_purchase_free_has_no_order";
ALTER TABLE "DigitalProductPurchase" ADD CONSTRAINT "digital_product_purchase_free_has_no_order"
  CHECK ("amountPaise" >= 0 AND ("amountPaise" = 0) = ("gatewayOrderId" IS NULL));
ALTER TABLE "DigitalProductAsset"
  DROP CONSTRAINT IF EXISTS "digital_product_asset_size_cap",
  ADD CONSTRAINT "digital_product_asset_size_cap"
    CHECK ("sizeBytes" >= 0 AND "sizeBytes" <= 2147483648) NOT VALID;
ALTER TABLE "DigitalProductAsset" VALIDATE CONSTRAINT "digital_product_asset_size_cap";
CREATE UNIQUE INDEX IF NOT EXISTS "digital_product_asset_one_verified_per_lineage"
  ON "DigitalProductAsset" ("lineageId")
  WHERE "status" = 'VERIFIED';
ALTER TABLE "DigitalProductPriceChange" DROP CONSTRAINT IF EXISTS "digital_product_price_change_free_or_min_paid";
ALTER TABLE "DigitalProductPriceChange" ADD CONSTRAINT "digital_product_price_change_free_or_min_paid"
  CHECK ("pricePaise" = 0 OR "pricePaise" >= 100);
ALTER TABLE "DigitalProductReview" DROP CONSTRAINT IF EXISTS "digital_product_review_rating_range";
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "digital_product_review_rating_range"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "DigitalProductReviewRevision" DROP CONSTRAINT IF EXISTS "digital_product_review_revision_rating_range";
ALTER TABLE "DigitalProductReviewRevision" ADD CONSTRAINT "digital_product_review_revision_rating_range"
  CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "DigitalProductReview" DROP CONSTRAINT IF EXISTS "digital_product_review_state";
ALTER TABLE "DigitalProductReview" ADD CONSTRAINT "digital_product_review_state"
  CHECK (("removedAt" IS NULL) = ("removalReason" IS NULL)
      AND ("replyBody" IS NULL) = ("repliedAt" IS NULL)
      AND ("replyRemovedAt" IS NULL OR "repliedAt" IS NOT NULL)
      AND ("reportReason" IS NULL) = ("reportedAt" IS NULL)
      AND ("reportResolvedAt" IS NULL OR "reportedAt" IS NOT NULL));
DROP TRIGGER IF EXISTS digital_product_review_purchase_matches ON "DigitalProductReview";
CREATE OR REPLACE FUNCTION assert_digital_product_review_purchase_matches() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "DigitalProductPurchase" p
    WHERE p."id" = NEW."purchaseId"
      AND p."buyerId" = NEW."buyerId"
      AND p."productId" = NEW."productId"
  ) THEN
    RAISE EXCEPTION
      'digital_product_review_purchase_matches: purchase % is not buyer % purchase of product %',
      NEW."purchaseId", NEW."buyerId", NEW."productId"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;
CREATE TRIGGER digital_product_review_purchase_matches
  BEFORE INSERT OR UPDATE OF "purchaseId", "buyerId", "productId" ON "DigitalProductReview"
  FOR EACH ROW
  WHEN (NEW."purchaseId" IS NOT NULL)
  EXECUTE FUNCTION assert_digital_product_review_purchase_matches();
COMMIT;
