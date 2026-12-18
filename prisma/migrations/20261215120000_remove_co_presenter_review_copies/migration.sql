-- A group review rates the event and its host. Only rows provably written as
-- co-presenter copies are touched: a GROUP review never edited by its author,
-- on an expert who holds a collaborator row on the event's plan, beside an
-- identical review by the same learner for the same event on an expert who
-- does not (the row the copy was written from). A review of a former host has
-- no such twin and stays. A copy no moderation row names is deleted with its
-- revisions; one a moderation report or action names stays for moderation and
-- is removed from every live read.
BEGIN;
SET LOCAL lock_timeout = '3s';

WITH "copy" AS (
  SELECT r."id",
    EXISTS (SELECT 1 FROM "ModerationReport" mr WHERE mr."reviewId" = r."id")
      OR EXISTS (SELECT 1 FROM "ModerationAction" ma WHERE ma."reviewId" = r."id") AS "named"
  FROM "ExpertReview" r
  JOIN "Appointment" a ON a."id" = r."appointmentId"
  LEFT JOIN "Webinar" w ON w."id" = a."webinarId"
  LEFT JOIN "Class" c ON c."id" = a."classId"
  WHERE r."track" = 'GROUP'
    AND r."ratingUnitId" IS NOT NULL
    AND r."revisionNo" = 1
    AND EXISTS (
      SELECT 1 FROM "Collaborator" k
      WHERE k."expertProfileId" = r."expertProfileId"
        AND (k."webinarPlanId" = w."webinarPlanId" OR k."classPlanId" = c."classPlanId")
    )
    AND EXISTS (
      SELECT 1 FROM "ExpertReview" s
      WHERE s."id" <> r."id"
        AND s."track" = 'GROUP'
        AND s."learnerProfileId" = r."learnerProfileId"
        AND s."appointmentId" = r."appointmentId"
        AND s."ratingUnitId" = r."ratingUnitId"
        AND s."rating" = r."rating"
        AND s."reviewDescription" IS NOT DISTINCT FROM r."reviewDescription"
        AND s."isAnonymous" = r."isAnonymous"
        AND NOT EXISTS (
          SELECT 1 FROM "Collaborator" k
          WHERE k."expertProfileId" = s."expertProfileId"
            AND (k."webinarPlanId" = w."webinarPlanId" OR k."classPlanId" = c."classPlanId")
        )
    )
), "deleted" AS (
  DELETE FROM "ExpertReview" r
  USING "copy" x
  WHERE r."id" = x."id" AND NOT x."named"
  RETURNING r."id"
)
UPDATE "ExpertReview" r
SET "deletedAt" = now(), "removedBy" = 'MODERATION', "updatedAt" = now()
FROM "copy" x
WHERE r."id" = x."id" AND x."named" AND r."deletedAt" IS NULL;

COMMIT;
