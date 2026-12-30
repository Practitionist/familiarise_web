/**
 * The daily seats-sold bell on real Postgres: it counts the seats confirmed in the day that are
 * still held, reads them off the history's time-ordered id, and leaves out a checkout in progress.
 */
import { formatInTimeZone, fromZonedTime } from "date-fns-tz";
import { expect, it, vi } from "vitest";
import { appendSeatHistory } from "../../../lib/booking/seat-history";
import {
  hasSeatsSoldSummaryWork,
  sendSeatsSoldSummaries,
  SUMMARY_HOUR,
} from "../../../lib/booking/seats-sold-summary";
import prisma from "../../../lib/prisma";
import { HOUR_MS } from "./harness";
import { seedHeldSeat, seedWebinar } from "./harness-seats";

const ZONE = "Asia/Kolkata";

/** Ten minutes after the next close of a summary day, so a join made now is in it. */
function afterNextClose(): Date {
  const now = Date.now();
  const closeOn = (at: number) =>
    fromZonedTime(
      `${formatInTimeZone(at, ZONE, "yyyy-MM-dd")}T${SUMMARY_HOUR}:00:00`,
      ZONE,
    ).getTime();
  const close = closeOn(now) > now ? closeOn(now) : closeOn(now + 24 * HOUR_MS);
  return new Date(close + 10 * 60_000);
}

it("counts the seats confirmed in the day that are still held", async () => {
  const webinar = await seedWebinar({ capacity: 20 });
  const seat = async (status: "SUCCEEDED" | "PENDING") => {
    const { buyer } = await seedHeldSeat(webinar, { status, expiresAt: null });
    return prisma.appointmentParticipant.findFirstOrThrow({
      where: {
        appointmentId: webinar.appointmentId,
        userId: buyer.userId,
      },
      select: { id: true },
    });
  };
  const paid = [await seat("SUCCEEDED"), await seat("SUCCEEDED")];
  const left = await seat("SUCCEEDED");
  await seat("PENDING");
  await appendSeatHistory(
    prisma,
    [...paid, left].map(({ id }) => ({
      participantId: id,
      appointmentId: webinar.appointmentId,
      fromStatus: "HELD",
      toStatus: "CONFIRMED" as const,
    })),
    { reason: "registered", actorUserId: null },
  );
  await prisma.appointmentParticipant.update({
    where: { id: left.id },
    data: { status: "CANCELLED" },
  });
  const host = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, role: "EXPERT" },
    select: { userId: true },
  });
  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: ZONE },
  });

  const now = afterNextClose();
  expect(await hasSeatsSoldSummaryWork(prisma, now, () => false)).toBe(true);
  const ring = vi.fn(async (..._args: unknown[]) => undefined);
  await sendSeatsSoldSummaries({
    db: prisma,
    now,
    ring,
    pastDeadline: () => false,
  });

  const bells = ring.mock.calls.filter(([userId]) => userId === host.userId);
  expect(bells).toHaveLength(1);
  expect(bells[0][1]).toMatchObject({
    summary: expect.stringMatching(/^2 people joined your webinar .* today\.$/),
    appointmentId: webinar.appointmentId,
  });
});
