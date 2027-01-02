/**
 * The 1:1 reschedule machine through its real doors: "any time works" opens a
 * preference-only request that holds the one-open reservation, so a second one
 * waits, and a request that moved nothing costs no reschedule. A move an older
 * build opened, which released its session first, is still put back or parked.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedLearner, seedHost, seedOneToOne } from "./harness";
import { asReleasedFirst } from "./harness-moves";

const sessionUser = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
  isPrivileged: (role: unknown) => role === "STAFF",
}));
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/rate-limit")>(
    "../../../lib/rate-limit",
  )),
  applyRateLimit: async () => null,
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/service", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

const poison = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/booking/reschedule-restore", async () => {
  const actual: typeof import("../../../lib/booking/reschedule-restore") =
    await vi.importActual<
      typeof import("../../../lib/booking/reschedule-restore")
    >("../../../lib/booking/reschedule-restore");
  return {
    ...actual,
    restoreRescheduledBooking: async (
      ...args: Parameters<typeof actual.restoreRescheduledBooking>
    ) => {
      if (poison.has(args[1].id)) throw new Error("poison row");
      return actual.restoreRescheduledBooking(...args);
    },
  };
});

import { POST as reschedule } from "../../../app/api/appointments/[appointmentId]/reschedule/route";
import { POST as withdraw } from "../../../app/api/appointments/[appointmentId]/reschedule/withdraw/route";
import { expireRescheduleProposals } from "../../../scripts/appointments/expire-reschedule-proposals";
import { grantPlatformReschedule } from "../../../lib/booking/platform-reschedule";
import { parkParentForUnrestoredEnding } from "../../../lib/booking/reschedule-restore";
import { RELEASE_ONE_WEEK_MESSAGE } from "../../../lib/booking/release-weeks";

const hoursAhead = (hours: number) =>
  new Date(Math.ceil((Date.now() + hours * HOUR_MS) / HOUR_MS) * HOUR_MS);

const post = (
  handler: typeof reschedule,
  path: string,
  appointmentId: string,
  body?: unknown,
  key?: string,
) =>
  handler(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}${path}`,
      {
        method: "POST",
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: {
                "Content-Type": "application/json",
                ...(key ? { "Idempotency-Key": key } : {}),
              },
            }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );

async function paidConsultation(startsAt = hoursAhead(24 * 5)) {
  const host = await seedHost();
  const buyer = await seedLearner();
  const booking = await seedOneToOne(
    "consultation",
    host,
    buyer,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null },
    },
  );
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  return { host, buyer, booking, startsAt };
}

async function bookingState(appointmentId: string, consultationId: string) {
  const [consultation, occurrences, requests] = await Promise.all([
    prisma.consultation.findUniqueOrThrow({
      where: { id: consultationId },
      select: { status: true },
    }),
    prisma.appointmentOccurrence.findMany({
      where: { appointmentId, deletedAt: null },
      select: { completionStatus: true, isTentative: true },
    }),
    prisma.rescheduleRequest.findMany({
      where: { appointmentId },
      select: {
        status: true,
        openForAppointmentId: true,
        originStatus: true,
        _count: { select: { proposedTimes: true } },
      },
    }),
  ]);
  return { status: consultation.status, occurrences, requests };
}

describe("1:1 reschedule lifecycle on the database", () => {
  it("'any time works' opens a preference-only request that the expiry sweep closes, the session on all along", async () => {
    const { booking } = await paidConsultation();
    const res = await post(reschedule, "/reschedule", booking.appointmentId);
    expect(res.status).toBe(200);
    expect((await res.json()).outcome).toBe("RELEASED");

    const released = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(released.status).toBe("APPROVED");
    expect(released.occurrences).toEqual([
      { completionStatus: "SCHEDULED", isTentative: false },
    ]);
    expect(released.requests).toEqual([
      {
        status: "PENDING_REVIEW",
        openForAppointmentId: booking.appointmentId,
        // Nothing was moved, so there is no status to put back.
        originStatus: null,
        _count: { proposedTimes: 0 },
      },
    ]);

    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const run = await expireRescheduleProposals({ maxPerRun: 25 });
    expect(run.errors).toEqual([]);

    const restored = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(restored.status).toBe("APPROVED");
    expect(restored.occurrences).toEqual([
      { completionStatus: "SCHEDULED", isTentative: false },
    ]);
    expect(restored.requests[0]).toMatchObject({
      status: "EXPIRED",
      openForAppointmentId: null,
    });
    const expired = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: booking.appointmentId },
      select: { restoredAt: true },
    });
    expect(expired.restoredAt).not.toBeNull();
  });

  it("a session an older build released is put back when its move lapses", async () => {
    const { booking } = await paidConsultation();
    await post(reschedule, "/reschedule", booking.appointmentId);
    await asReleasedFirst(booking.appointmentId);
    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    await expireRescheduleProposals({ maxPerRun: 25 });

    await expect(
      bookingState(booking.appointmentId, booking.consultationId!),
    ).resolves.toMatchObject({
      status: "APPROVED",
      occurrences: [{ completionStatus: "SCHEDULED", isTentative: false }],
      requests: [{ status: "EXPIRED", openForAppointmentId: null }],
    });
  });

  it("a session an older build released, its time taken since, stays released when the move lapses, and both parties are told", async () => {
    const { host, booking, buyer, startsAt } = await paidConsultation();
    expect(
      (await post(reschedule, "/reschedule", booking.appointmentId)).status,
    ).toBe(200);
    await asReleasedFirst(booking.appointmentId);
    // Another buyer takes the expert's original time while the proposal is open.
    const other = await seedLearner();
    await seedOneToOne(
      "consultation",
      host,
      other,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const run = await expireRescheduleProposals({ maxPerRun: 25 });

    expect(run.proposalsExpiredUnrestored).toBe(1);
    const after = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(after.occurrences).toEqual([
      { completionStatus: "RESCHEDULED", isTentative: true },
    ]);
    const request = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: booking.appointmentId },
      select: { id: true, status: true },
    });
    expect(request.status).toBe("EXPIRED");
    const mails = await prisma.emailOutbox.findMany({
      where: {
        entityRef: `appointment:${booking.appointmentId}`,
        subject: "Your consultation time was released",
      },
      select: { deliveryUserId: true },
    });
    expect(mails.map((m) => m.deliveryUserId).sort()).toEqual(
      [host.userId, buyer.userId].sort(),
    );
  });

  it("a staff request opens once, on nobody's limit, and the expiry leaves the session where it was", async () => {
    const { booking } = await paidConsultation();
    const staff = await seedLearner();
    sessionUser.current = {
      id: staff.userId,
      role: "STAFF",
      learnerProfileId: null,
      expertProfileId: null,
      name: "Support",
    };
    const release = () => {
      const request = new NextRequest(
        `http://localhost/api/appointments/${booking.appointmentId}/reschedule`,
        {
          method: "POST",
          body: JSON.stringify({ reason: "The learner rang us" }),
          headers: { "Content-Type": "application/json" },
        },
      );
      grantPlatformReschedule(request, randomUUID());
      return reschedule(request, {
        params: Promise.resolve({ appointmentId: booking.appointmentId }),
      });
    };
    expect((await release()).status).toBe(200);
    const again = await release();
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("RESCHEDULE_ALREADY_OPEN");

    await expect(
      prisma.rescheduleRequest.findMany({
        where: { appointmentId: booking.appointmentId },
        select: { initiatorRole: true, initiatedById: true, reason: true },
      }),
    ).resolves.toEqual([
      { initiatorRole: "OPERATOR", initiatedById: staff.userId, reason: null },
    ]);

    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await expireRescheduleProposals({ maxPerRun: 25 });
    await expect(
      bookingState(booking.appointmentId, booking.consultationId!),
    ).resolves.toMatchObject({
      status: "APPROVED",
      occurrences: [{ completionStatus: "SCHEDULED", isTentative: false }],
      requests: [{ status: "EXPIRED", openForAppointmentId: null }],
    });
  });

  it("a request that stopped after its commit is finished by the retry, never repeated", async () => {
    const { host, booking, buyer } = await paidConsultation();
    const key = `reschedule-${randomUUID()}`;
    const send = () =>
      post(reschedule, "/reschedule", booking.appointmentId, {}, key);
    const crash = () =>
      prisma.idempotencyRecord.updateMany({
        where: { key, userId: buyer.userId },
        data: {
          completedAt: null,
          responseStatus: null,
          lockedUntilAt: new Date(Date.now() - 1_000),
        },
      });
    const requests = () =>
      prisma.rescheduleRequest.count({
        where: { appointmentId: booking.appointmentId },
      });
    const first = await (await send()).json();
    expect(first.outcome).toBe("RELEASED");
    expect(await requests()).toBe(1);
    await crash();

    const retried = await send();
    expect(retried.status).toBe(200);
    expect(retried.headers.get("Idempotent-Replay")).toBeNull();
    expect(await retried.json()).toEqual(first);
    expect(await requests()).toBe(1);
    // The expert's email was claimed once, by the run that staged it.
    expect(
      await prisma.idempotencyRecord.count({
        where: { scope: "APPOINTMENT_RESCHEDULED", userId: host.userId },
      }),
    ).toBe(1);

    // Withdrawn since: the retry says so instead of asking again.
    await post(withdraw, "/reschedule/withdraw", booking.appointmentId);
    await crash();
    const late = await send();
    expect(late.status).toBe(409);
    expect((await late.json()).code).toBe("PROPOSAL_NOT_OPEN");
    const { status, requests: opened } = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(status).toBe("APPROVED");
    expect(opened).toHaveLength(1);
  });

  it("two requests at once: one opens, the other is refused", async () => {
    const { booking } = await paidConsultation();
    const answers = await Promise.all([
      post(reschedule, "/reschedule", booking.appointmentId),
      post(reschedule, "/reschedule", booking.appointmentId),
    ]);
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses[0]).toBe(200);
    expect([409, 423]).toContain(statuses[1]);

    const state = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(state.requests).toHaveLength(1);

    // A later second request is refused outright while the first is open.
    const again = await post(reschedule, "/reschedule", booking.appointmentId);
    expect(again.status).toBe(409);
    expect((await again.json()).code).toBe("RESCHEDULE_ALREADY_OPEN");
  });

  it("puts an older build's move back from the recorded origin when no history row is near the request", async () => {
    const { booking } = await paidConsultation();
    expect(
      (await post(reschedule, "/reschedule", booking.appointmentId)).status,
    ).toBe(200);
    await asReleasedFirst(booking.appointmentId);
    // No history row lies within 5 s of the request, so only its own record says the origin.
    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: booking.appointmentId },
      data: { createdAt: new Date(Date.now() + 60_000) },
    });

    const res = await post(
      withdraw,
      "/reschedule/withdraw",
      booking.appointmentId,
    );
    expect(res.status).toBe(200);
    const state = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(state.status).toBe("APPROVED");
    expect(state.occurrences).toEqual([
      { completionStatus: "SCHEDULED", isTentative: false },
    ]);
  });

  it("a withdrawn or expired-and-restored request costs no reschedule", async () => {
    const { booking } = await paidConsultation();
    for (let i = 0; i < 3; i++) {
      const res = await post(reschedule, "/reschedule", booking.appointmentId);
      expect(res.status).toBe(200);
      if (i % 2 === 0) {
        await post(withdraw, "/reschedule/withdraw", booking.appointmentId);
      } else {
        await prisma.rescheduleRequest.updateMany({
          where: {
            appointmentId: booking.appointmentId,
            openForAppointmentId: { not: null },
          },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        });
        await expireRescheduleProposals({ maxPerRun: 25 });
      }
    }
    // Three requests, none of which moved the session: the fourth is allowed.
    const fourth = await post(reschedule, "/reschedule", booking.appointmentId);
    expect(fourth.status).toBe(200);
  });

  it("a new time inside 24 hours waits for acceptance; under the acceptance lead, or with a live pay link, it is refused", async () => {
    const hourAt = (at: Date) =>
      [0, 1].map((half) => ({
        startsAt: new Date(at.getTime() + half * 30 * 60_000).toISOString(),
        endsAt: new Date(at.getTime() + (half + 1) * 30 * 60_000).toISOString(),
      }));

    // A time 3 hours away is a request the other side answers, never a move.
    const { booking } = await paidConsultation();
    const soon = await post(reschedule, "/reschedule", booking.appointmentId, {
      proposedSlots: hourAt(hoursAhead(3)),
    });
    expect(soon.status).toBe(200);
    expect(await soon.json()).toMatchObject({
      autoConfirmed: false,
      autoConfirmReason: "NEEDS_ACCEPTANCE",
      outcome: "AWAITING_ANSWER",
    });
    const waiting = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(waiting.requests).toEqual([
      expect.objectContaining({
        status: "PENDING_REVIEW",
        openForAppointmentId: booking.appointmentId,
      }),
    ]);
    expect(waiting.occurrences).toEqual([
      { completionStatus: "SCHEDULED", isTentative: false },
    ]);

    // A session itself inside 24 hours: the proposal lapses 15 minutes before it.
    const near = await paidConsultation(hoursAhead(6));
    const nearRes = await post(
      reschedule,
      "/reschedule",
      near.booking.appointmentId,
      { proposedSlots: hourAt(hoursAhead(30)) },
    );
    expect(nearRes.status).toBe(200);
    const nearRequest = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: near.booking.appointmentId },
      select: { status: true, expiresAt: true },
    });
    expect(nearRequest.status).toBe("PENDING_REVIEW");
    expect(nearRequest.expiresAt?.getTime()).toBe(
      near.startsAt.getTime() - 15 * 60_000,
    );

    // A paid booking's proposed time still needs the 15-minute acceptance lead.
    const late = await paidConsultation();
    const tooSoon = await post(
      reschedule,
      "/reschedule",
      late.booking.appointmentId,
      {
        proposedSlots: hourAt(
          new Date(Math.ceil((Date.now() + 5 * 60_000) / 60_000) * 60_000),
        ),
      },
    );
    expect(tooSoon.status).toBe(400);
    expect((await tooSoon.json()).code).toBe("PROPOSAL_TOO_SOON");
    expect(
      (
        await bookingState(
          late.booking.appointmentId,
          late.booking.consultationId!,
        )
      ).requests,
    ).toEqual([]);

    const host = await seedHost();
    const buyer = await seedLearner();
    const startsAt = hoursAhead(24 * 5);
    const unpaid = await seedOneToOne(
      "consultation",
      host,
      buyer,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        isTentative: true,
        payment: { status: "PENDING" },
      },
    );
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
    const live = await post(reschedule, "/reschedule", unpaid.appointmentId);
    expect(live.status).toBe(409);
    expect((await live.json()).code).toBe("PAY_LINK_LIVE");
    const untouched = await bookingState(
      unpaid.appointmentId,
      unpaid.consultationId!,
    );
    expect(untouched.status).toBe("APPROVED_PENDING_PAYMENT");
    expect(untouched.requests).toEqual([]);
  });

  it("a park the database refuses leaves the transaction able to commit the ending", async () => {
    const { booking } = await paidConsultation();
    await post(reschedule, "/reschedule", booking.appointmentId);
    await asReleasedFirst(booking.appointmentId);
    const request = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: booking.appointmentId },
      include: {
        appointment: { select: { consultationId: true, mentorshipId: true } },
      },
    });

    const park = await prisma.$transaction(async (tx) => {
      await tx.rescheduleRequest.update({
        where: { id: request.id },
        data: { status: "DECLINED", openForAppointmentId: null },
      });
      return parkParentForUnrestoredEnding(tx, request, {
        // No such user, so the history row breaks its foreign key.
        actorUserId: randomUUID(),
        reason: "test",
        op: "test-park",
      });
    });

    expect(park.parkError).toBeDefined();
    const after = await bookingState(
      booking.appointmentId,
      booking.consultationId!,
    );
    expect(after.requests[0]).toMatchObject({ status: "DECLINED" });
    expect(after.status).toBe("PENDING");
  });

  it("one failing proposal is rotated behind the rest instead of blocking the run", async () => {
    const first = await paidConsultation();
    expect(
      (await post(reschedule, "/reschedule", first.booking.appointmentId))
        .status,
    ).toBe(200);
    const second = await paidConsultation();
    expect(
      (await post(reschedule, "/reschedule", second.booking.appointmentId))
        .status,
    ).toBe(200);
    const bad = await prisma.rescheduleRequest.findFirstOrThrow({
      where: { appointmentId: first.booking.appointmentId },
    });
    poison.add(bad.id);
    // Both lapsed; the bad one is first in line.
    await prisma.rescheduleRequest.update({
      where: { id: bad.id },
      data: {
        expiresAt: new Date(Date.now() - 60_000),
        updatedAt: new Date(Date.now() - 120_000),
      },
    });
    await prisma.rescheduleRequest.updateMany({
      where: { appointmentId: second.booking.appointmentId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });

    const run = await expireRescheduleProposals({ maxPerRun: 25 });
    poison.clear();
    expect(run.errors).toEqual([expect.stringContaining(bad.id)]);
    const good = await bookingState(
      second.booking.appointmentId,
      second.booking.consultationId!,
    );
    expect(good.status).toBe("APPROVED");
    expect(good.requests[0]).toMatchObject({ status: "EXPIRED" });
    const rotated = await prisma.rescheduleRequest.findUniqueOrThrow({
      where: { id: bad.id },
      select: { status: true, updatedAt: true },
    });
    expect(rotated.status).toBe("PENDING_REVIEW");
    expect(rotated.updatedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("a move spanning two plan weeks", () => {
  it("is refused; one week at a time works, and every session stays on", async () => {
    const host = await seedHost();
    const buyer = await seedLearner();
    const first = hoursAhead(24 * 3);
    const booking = await seedOneToOne(
      "mentorship",
      host,
      buyer,
      { startsAt: first, endsAt: new Date(first.getTime() + HOUR_MS) },
      {
        status: "APPROVED",
        isTentative: false,
        payment: { status: "SUCCEEDED", expiresAt: null },
      },
    );
    const sub = await prisma.mentorship.findUniqueOrThrow({
      where: { id: booking.mentorshipId! },
      select: { mentorshipPlanId: true },
    });
    await prisma.mentorshipPlan.update({
      where: { id: sub.mentorshipPlanId },
      data: { sessionsPerWeek: 1, durationInMonths: 1, totalSessions: 4 },
    });
    // This week's session and next week's (opened once this week was full).
    const second = new Date(first.getTime() + 7 * 24 * HOUR_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: booking.appointmentId,
        ordinal: 2,
        startsAt: second,
        endsAt: new Date(second.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "SCHEDULED",
      },
    });
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
    const booked = () =>
      prisma.appointmentOccurrence.count({
        where: {
          appointmentId: booking.appointmentId,
          completionStatus: "SCHEDULED",
          isTentative: false,
        },
      });

    const both = await post(reschedule, "/reschedule", booking.appointmentId);
    expect(both.status).toBe(409);
    expect(await both.json()).toMatchObject({
      code: "RELEASE_ONE_WEEK",
      error: RELEASE_ONE_WEEK_MESSAGE,
    });
    expect(
      await prisma.rescheduleRequest.count({
        where: { appointmentId: booking.appointmentId },
      }),
    ).toBe(0);

    const one = await post(reschedule, "/reschedule", booking.appointmentId, {
      slotIds: [booking.occurrenceId],
    });
    expect(one.status).toBe(200);
    expect(await booked()).toBe(2);
  }, 60_000);
});
