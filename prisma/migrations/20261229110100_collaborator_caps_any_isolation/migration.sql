-- The collaborator caps hold at every isolation level: the plan row is written, with no value
-- changed, instead of only locked, so a REPEATABLE READ writer that waited for another one fails
-- with 40001 and retries, instead of counting from a snapshot that lacks the other's row.

BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION assert_collaborator_plan_caps() RETURNS trigger AS $$
DECLARE
  live_count integer;
  live_share integer;
BEGIN
  IF NEW."status" NOT IN ('PENDING', 'ACCEPTED') THEN
    RETURN NULL;
  END IF;

  IF NEW."webinarPlanId" IS NOT NULL THEN
    UPDATE "WebinarPlan" SET "updatedAt" = "updatedAt" + INTERVAL '0' WHERE "id" = NEW."webinarPlanId";
    SELECT count(*), COALESCE(sum("revenueShareBps"), 0)
      INTO live_count, live_share
      FROM "Collaborator"
      WHERE "webinarPlanId" = NEW."webinarPlanId"
        AND "status" IN ('PENDING', 'ACCEPTED');
  ELSE
    UPDATE "ClassPlan" SET "updatedAt" = "updatedAt" + INTERVAL '0' WHERE "id" = NEW."classPlanId";
    SELECT count(*), COALESCE(sum("revenueShareBps"), 0)
      INTO live_count, live_share
      FROM "Collaborator"
      WHERE "classPlanId" = NEW."classPlanId"
        AND "status" IN ('PENDING', 'ACCEPTED');
  END IF;

  IF live_count > 3 THEN
    RAISE EXCEPTION 'a plan carries at most 3 pending or accepted collaborators'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_plan_team_size';
  END IF;
  IF live_share > 9000 THEN
    RAISE EXCEPTION 'collaborator shares on a plan sum to at most 9000 basis points, not %', live_share
      USING ERRCODE = 'check_violation', CONSTRAINT = 'collaborator_plan_share_total';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

COMMIT;
