-- A plan stores the host's screen-share choice, which sets its minimum price. A webinar or class plan may also name the
-- fewest paid seats it runs for, and each event records when its host was asked and when it was confirmed to run.
-- Additive. The later _validate folder validates the checks added NOT VALID here.
BEGIN;
SET LOCAL lock_timeout = '3s';

CREATE TYPE "PlanScreenShare" AS ENUM ('NONE', 'P720', 'P1080', 'P1440');
ALTER TABLE "ConsultationPlan" ADD COLUMN "screenShare" "PlanScreenShare" NOT NULL DEFAULT 'P720';
ALTER TABLE "MentorshipPlan" ADD COLUMN "screenShare" "PlanScreenShare" NOT NULL DEFAULT 'P720';
ALTER TABLE "WebinarPlan" ADD COLUMN "screenShare" "PlanScreenShare" NOT NULL DEFAULT 'P720';
ALTER TABLE "ClassPlan" ADD COLUMN "screenShare" "PlanScreenShare" NOT NULL DEFAULT 'P720';

ALTER TABLE "WebinarPlan" ADD COLUMN "minSeats" INTEGER;
ALTER TABLE "WebinarPlan" ADD CONSTRAINT "webinar_plan_min_seats_range" CHECK ("minSeats" IS NULL OR ("minSeats" >= 3 AND "minSeats" <= "maxParticipants")) NOT VALID;
ALTER TABLE "ClassPlan" ADD COLUMN "minSeats" INTEGER;
ALTER TABLE "ClassPlan" ADD CONSTRAINT "class_plan_min_seats_range" CHECK ("minSeats" IS NULL OR ("minSeats" >= 3 AND "minSeats" <= "maxParticipants")) NOT VALID;

ALTER TABLE "Webinar" ADD COLUMN "minSeatsAskedFor" TIMESTAMPTZ(3);
ALTER TABLE "Webinar" ADD COLUMN "minSeatsConfirmedAt" TIMESTAMPTZ(3);
ALTER TABLE "Class" ADD COLUMN "minSeatsAskedFor" TIMESTAMPTZ(3);
ALTER TABLE "Class" ADD COLUMN "minSeatsConfirmedAt" TIMESTAMPTZ(3);

COMMIT;
