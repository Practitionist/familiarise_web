-- A group review rates the event and its host: a GROUP review naming anyone
-- other than the host of its event's plan is a co-presenter copy, removed here.
-- Its revisions go with it through their cascade. A copy a moderation report or
-- action names is kept, because those rows require the review they record.
BEGIN;
SET LOCAL lock_timeout = '3s';

DELETE FROM "ExpertReview" r
USING "Appointment" a
LEFT JOIN "Webinar" w ON w."id" = a."webinarId"
LEFT JOIN "WebinarPlan" wp ON wp."id" = w."webinarPlanId"
LEFT JOIN "Class" c ON c."id" = a."classId"
LEFT JOIN "ClassPlan" cp ON cp."id" = c."classPlanId"
WHERE a."id" = r."appointmentId"
  AND r."track" = 'GROUP'
  AND COALESCE(wp."expertProfileId", cp."expertProfileId") IS NOT NULL
  AND r."expertProfileId" <> COALESCE(wp."expertProfileId", cp."expertProfileId")
  AND NOT EXISTS (SELECT 1 FROM "ModerationReport" mr WHERE mr."reviewId" = r."id")
  AND NOT EXISTS (SELECT 1 FROM "ModerationAction" ma WHERE ma."reviewId" = r."id");

COMMIT;
