/**
 * A paid consultation parked after a failed restore, on real Postgres: the
 * expiry run leaves it alone inside both deadlines, and cancels it with a full
 * refund owed in the same commit once 48 h pass after the released session's
 * original start; a strike lands only when the consultant started the move.
 */
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost, seedOneToOne } from "./harness";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";

vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import { cancelAgedParkedConsultations } from "../../../lib/booking/parked-consultation-sweep";

refundOnRowsEachTest();

const PRICE = 150_000;

/** A paid consultation whose only session was released and never re-placed. */
async function seedParked(opts: {
  startsInHours: number;
  resolvedHoursAgo: number;
  initiator: "LEARNER" | "EXPERT";
}) {
  const host = await seedHost();
  const consultee = await seedConsultee();
  const startsAt = new Date(Date.now() + opts.startsInHours * HOUR_MS);
  const booking = await seedOneToOne(
    "consultation",
    host,
    consultee,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: true,
      completionStatus: "RESCHEDULED",
      participantStatus: "CONFIRMED",
      payment: { status: "SUCCEEDED", amount: PRICE, expiresAt: null },
    },
  );
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId: booking.appointmentId,
      initiatorRole: opts.initiator,
      initiatedById:
        opts.initiator === "EXPERT" ? host.userId : consultee.userId,
      status: "DECLINED",
      releasedOccurrenceIds: [booking.occurrenceId],
      releasedSessions: [{ ordinal: 1, startsAt: startsAt.toISOString() }],
      originStatus: "APPROVED",
      expiresAt: new Date(Date.now() - opts.resolvedHoursAgo * HOUR_MS),
      resolvedAt: new Date(Date.now() - opts.resolvedHoursAgo * HOUR_MS),
      reason: `db tier ${randomUUID().slice(0, 6)}`,
    },
  });
  return { host, consultee, booking };
}

async function strikesFor(consultantProfileId: string) {
  return prisma.systemEvent.count({
    where: { correlationId: `expert-reliability:${consultantProfileId}` },
  });
}

describe("the parked-consultation sweep", () => {
  it("leaves a park inside both deadlines alone", async () => {
    const { booking } = await seedParked({
      startsInHours: 72,
      resolvedHoursAgo: 24,
      initiator: "EXPERT",
    });

    await cancelAgedParkedConsultations();

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: booking.consultationId ?? "" },
      select: { status: true },
    });
    expect(row.status).toBe("APPROVED");
  });

  it("cancels 48 h past the original start with a full refund and a strike on a consultant-started move", async () => {
    const { host, booking } = await seedParked({
      startsInHours: -50,
      resolvedHoursAgo: 24,
      initiator: "EXPERT",
    });

    const result = await cancelAgedParkedConsultations();

    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: booking.consultationId ?? "" },
      select: { status: true },
    });
    expect(row.status).toBe("CANCELLED");
    const released = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: booking.occurrenceId },
      select: { completionStatus: true },
    });
    expect(released.completionStatus).toBe("CANCELLED");
    expect(await refundedPaise(booking.payment?.id ?? "")).toBe(PRICE);
    expect(await strikesFor(host.expertProfileId)).toBe(1);
  });

  it("cancels 7 days after the park with no strike on a consultee-started move", async () => {
    const { host, booking } = await seedParked({
      startsInHours: 24 * 10,
      resolvedHoursAgo: 24 * 7 + 1,
      initiator: "LEARNER",
    });

    await cancelAgedParkedConsultations();

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: booking.consultationId ?? "" },
      select: { status: true },
    });
    expect(row.status).toBe("CANCELLED");
    expect(await refundedPaise(booking.payment?.id ?? "")).toBe(PRICE);
    expect(await strikesFor(host.expertProfileId)).toBe(0);
  });

  it("pages past an older park that waits, so the newer one is cancelled", async () => {
    const held = await seedParked({
      startsInHours: -50,
      resolvedHoursAgo: 24,
      initiator: "LEARNER",
    });
    const healthy = await seedParked({
      startsInHours: -50,
      resolvedHoursAgo: 24,
      initiator: "LEARNER",
    });
    // Another door's partial refund holds the older park's payment, so its cancel waits.
    await prisma.payment.update({
      where: { id: held.booking.payment?.id ?? "" },
      data: {
        refundOwedKey: `db-tier-held:${randomUUID()}`,
        refundOwedPaise: 500,
        refundOwedReason: "db tier partial refund",
        refundOwedAt: new Date(),
      },
    });
    // The two oldest aged parks in the database, the held one first.
    const base = new Date("2001-01-01T00:00:00Z").getTime();
    await prisma.consultation.update({
      where: { id: held.booking.consultationId ?? "" },
      data: { updatedAt: new Date(base) },
    });
    await prisma.consultation.update({
      where: { id: healthy.booking.consultationId ?? "" },
      data: { updatedAt: new Date(base + 1_000) },
    });

    const result = await cancelAgedParkedConsultations({ maxRows: 1 });

    expect(result.cancelled).toBe(1);
    const statuses = await prisma.consultation.findMany({
      where: {
        id: {
          in: [
            held.booking.consultationId ?? "",
            healthy.booking.consultationId ?? "",
          ],
        },
      },
      select: { id: true, status: true },
    });
    expect(Object.fromEntries(statuses.map((r) => [r.id, r.status]))).toEqual({
      [held.booking.consultationId ?? ""]: "APPROVED",
      [healthy.booking.consultationId ?? ""]: "CANCELLED",
    });
  });

  it("leaves a park whose newest failed restore is recent, whatever older ones exist", async () => {
    const { consultee, booking } = await seedParked({
      startsInHours: 24 * 10,
      resolvedHoursAgo: 24 * 8,
      initiator: "LEARNER",
    });
    // Parked again yesterday: the seven days run from this one.
    const recent = new Date(Date.now() - 24 * HOUR_MS);
    await prisma.rescheduleRequest.create({
      data: {
        appointmentId: booking.appointmentId,
        initiatorRole: "LEARNER",
        initiatedById: consultee.userId,
        status: "EXPIRED",
        releasedOccurrenceIds: [booking.occurrenceId],
        releasedSessions: [],
        originStatus: "APPROVED",
        expiresAt: recent,
        resolvedAt: recent,
        reason: `db tier ${randomUUID().slice(0, 6)}`,
      },
    });

    await cancelAgedParkedConsultations();

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: booking.consultationId ?? "" },
      select: { status: true },
    });
    expect(row.status).toBe("APPROVED");
  });
});
