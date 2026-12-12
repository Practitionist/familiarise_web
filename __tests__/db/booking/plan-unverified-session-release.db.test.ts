/**
 * A plan session parked UNVERIFIED dates its tranche but does not release it,
 * on real Postgres. The outcome sweep parks a past session with no room
 * (OFFLINE) and the completion pass dates its week; past the hold, the release
 * run leaves the tranche PENDING while an operator owes a decision. Ruled held,
 * the tranche releases; ruled expert absent, it loses its date and stays.
 */
import type { OccurrenceOutcome } from "@prisma/client";
import prisma from "../../../lib/prisma";
import {
  decideSlotOutcome,
  OUTCOME_SLOT_SELECT,
} from "../../../lib/booking/session-outcome-sweep";
import { settleSubscriptionCycleWithNotice } from "../../../lib/booking/subscription-cycle";
import { setSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import {
  HOUR_MS,
  seedConsultee,
  seedHost,
  seedPaidSubscription,
} from "./harness";

const DAY_MS = 24 * HOUR_MS;

/** A live plan of two weekly sessions: the first ended three days ago with no room on record, the second next week. */
async function seedPlanWithRoomlessSession() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const periodStart = new Date(Date.now() - 10 * DAY_MS);
  const { mentorshipId, appointmentId } = await seedPaidSubscription(
    host,
    buyer,
    periodStart,
    { sessionsPerWeek: 1, totalSessions: 2 },
  );
  await prisma.mentorship.update({
    where: { id: mentorshipId },
    data: { status: "APPROVED" },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true },
  });
  const session = (ordinal: number, startsAt: Date) =>
    prisma.appointmentOccurrence.create({
      data: {
        appointmentId,
        ordinal,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "SCHEDULED",
      },
      select: { id: true },
    });
  const past = await session(1, new Date(Date.now() - 3 * DAY_MS));
  await session(2, new Date(Date.now() + 4 * DAY_MS));
  for (const cycleOrdinal of [0, 1]) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(200_000),
        platformFeePaise: BigInt(40_000),
        expertSharePaise: BigInt(160_000),
        cycleOrdinal,
        status: "PENDING",
        holdUntilAt: null,
      },
    });
  }
  return { appointmentId, paymentId: payment.id, sessionId: past.id };
}

const firstTranche = (paymentId: string) =>
  prisma.expertEarnings.findFirstOrThrow({
    where: { paymentId, cycleOrdinal: 0 },
    select: { id: true, status: true, holdUntilAt: true },
  });

it.each<[string, OccurrenceOutcome, { dated: boolean; status: string }]>([
  ["ruled held, it releases", "HELD", { dated: true, status: "READY" }],
  [
    "ruled expert absent, it loses its date and stays",
    "HOST_ABSENT",
    { dated: false, status: "PENDING" },
  ],
])(
  "a week whose session is parked UNVERIFIED is dated but held from release; %s",
  async (_case, outcome, after) => {
    const plan = await seedPlanWithRoomlessSession();
    const slot = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: plan.sessionId },
      select: OUTCOME_SLOT_SELECT,
    });
    expect(
      await decideSlotOutcome(slot, { now: new Date(), outages: [] }),
    ).toMatchObject({ kind: "written", to: "UNVERIFIED", moved: true });
    await prisma.$transaction((tx) =>
      settleSubscriptionCycleWithNotice(tx, {
        appointmentId: plan.appointmentId,
        now: new Date(),
      }),
    );
    const dated = await firstTranche(plan.paymentId);
    expect(dated.holdUntilAt).not.toBeNull();

    // The subscription hold on the parked week has passed.
    await prisma.expertEarnings.update({
      where: { id: dated.id },
      data: { holdUntilAt: new Date(Date.now() - HOUR_MS) },
    });
    await releaseEarningsFromHold();
    expect((await firstTranche(plan.paymentId)).status).toBe("PENDING");

    const operator = await seedConsultee();
    await prisma.$transaction((tx) =>
      setSessionOutcome(tx, {
        occurrenceId: plan.sessionId,
        outcome,
        actorUserId: operator.userId,
      }),
    );
    await releaseEarningsFromHold();

    const settled = await firstTranche(plan.paymentId);
    expect({
      dated: settled.holdUntilAt !== null,
      status: settled.status,
    }).toEqual(after);
  },
);
