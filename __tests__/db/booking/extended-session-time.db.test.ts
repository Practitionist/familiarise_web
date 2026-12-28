/**
 * An extended session keeps its booked end on its row and its extra 15 minutes
 * on its room, on real Postgres: every reader that refuses an overlap counts
 * those minutes for both people, and a session starting after them is free.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { findLearnerClashes } from "../../../lib/payments/checkout/occupancy-validate";
import { assertExpertAvailableForWindows } from "../../../lib/collaborators/availability";
import { ScheduleValidationService } from "../../../utils/scheduling-engine/ScheduleValidationService";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "./harness";

const HALF_HOUR_MS = HOUR_MS / 2;

/** A confirmed 10:00 to 11:00 session, its room extended to 11:15 or not. */
async function seedSession(extendedSeconds: number) {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(4, 10);
  const endsAt = new Date(startsAt.getTime() + HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  await prisma.meeting.create({
    data: {
      appointmentOccurrenceId: booking.occurrenceId,
      streamCallId: `occurrence-${randomUUID()}`,
      extendedSeconds,
      extensionsUsed: extendedSeconds > 0 ? 1 : 0,
    },
  });
  return { host, learner, endsAt };
}

/** Whether each reader finds the half hour from `startsAt` taken. */
async function takenAt(
  { host, learner }: Awaited<ReturnType<typeof seedSession>>,
  startsAt: Date,
) {
  const window = {
    startsAt,
    endsAt: new Date(startsAt.getTime() + HALF_HOUR_MS),
  };
  const engine = new ScheduleValidationService(prisma);
  const other = await seedHost();
  return {
    learnerAtCheckout:
      (
        await findLearnerClashes(prisma, {
          userId: learner.userId,
          windows: [window],
          selfHoldAppointmentIds: [],
        })
      ).length > 0,
    learnerInTheEngine: !(
      await engine.revalidateConflicts(
        [startsAt],
        other.userId,
        undefined,
        learner.userId,
        undefined,
        other.expertProfileId,
      )
    ).isValid,
    expert: await assertExpertAvailableForWindows(prisma, {
      expertProfileId: host.expertProfileId,
      expertUserId: host.userId,
      windows: [window],
    }).then(
      () => false,
      () => true,
    ),
  };
}

const ALL = (taken: boolean) => ({
  learnerAtCheckout: taken,
  learnerInTheEngine: taken,
  expert: taken,
});

describe("the minutes after a session's booked end", () => {
  it("are taken for both people while the room is extended, and free after it", async () => {
    const extended = await seedSession(900);
    expect(await takenAt(extended, extended.endsAt)).toEqual(ALL(true));
    expect(
      await takenAt(
        extended,
        new Date(extended.endsAt.getTime() + HALF_HOUR_MS),
      ),
    ).toEqual(ALL(false));
  });

  it("are free after a session nobody extended", async () => {
    const plain = await seedSession(0);
    expect(await takenAt(plain, plain.endsAt)).toEqual(ALL(false));
  });
});
