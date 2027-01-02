-- The weekly times a class promises its learners, in minutes from Sunday 00:00 in the class's own zone.
-- No backfill: a class from before this column promises none, and keeps every rule it has.
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE "Class" ADD COLUMN "promisedTimes" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "Class" ADD CONSTRAINT "class_promised_times_in_one_week"
  CHECK (
    "promisedTimes" IS NULL
    OR (
      array_position("promisedTimes", NULL) IS NULL
      AND 0 <= ALL ("promisedTimes")
      AND 10080 > ALL ("promisedTimes")
    )
  ) NOT VALID;
COMMIT;
