/**
 * The doors that void a group session or cancel a person's bookings, on real Postgres: without the typed
 * word nothing is written and no audit row exists; what each dialog says it will cancel or refund is read
 * from the same rows the action works on, an organisation-funded seat and a co-presented event included.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedUser } from "../seed";
import { opsAdmin } from "../booking/harness-edges.vt";
import { HOUR_MS, seedHost } from "../booking/harness";
import {
  acceptedCoInstructor,
  CLASS_UNDER_WAY as SHAPE,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series.vt";
import { refundOnRowsEachTest } from "../booking/harness-refunds.vt";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { settleCancelledSessionForOne } from "../../../scripts/appointments/settle-cancelled-sessions";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).opsAdminAuthMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges.vt")>(
      "../booking/harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
// The reviewed notice is not this suite's subject, and its renderer needs --experimental-vm-modules under Jest.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));
vi.mock("../../../lib/maintenance-cron", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/maintenance-cron")>(
    "../../../lib/maintenance-cron",
  )),
  readMaintenancePhase: async () => "OFF",
}));

import {
  GET as previewOutcome,
  POST as setOutcome,
} from "../../../app/api/admin/sessions/[occurrenceId]/outcome/route";
import { POST as confirmOutcome } from "../../../app/api/admin/sessions/[occurrenceId]/confirm/route";
import { POST as declare } from "../../../app/api/admin/incidents/route";
import { POST as moderate } from "../../../app/api/staff/moderation/reports/[reportId]/action/route";
import { GET as cancelImpact } from "../../../app/api/admin/users/[userId]/cancel-impact/route";

refundOnRowsEachTest();

const REASON = "Checked with both sides on the phone";
const request = (body?: object) =>
  new NextRequest("https://db-tier.invalid/api", {
    method: body ? "POST" : "GET",
    ...(body ? { body: JSON.stringify({ reason: REASON, ...body }) } : {}),
  });
const at = (occurrenceId: string) => ({
  params: Promise.resolve({ occurrenceId }),
});
const auditRows = (targetId: string) =>
  prisma.opsActionLog.count({ where: { targetId } });
const sessionOf = (id: string) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id },
    select: {
      completionStatus: true,
      outcome: true,
      outcomeConfirmedAt: true,
    },
  });

beforeAll(async () => {
  Object.assign(opsAdmin, { id: (await seedUser("ADMIN")).userId });
});

/**
 * A class whose settle refunds three seats: a card's, an organisation's, and an older one with no payment link.
 * A paid seat still HELD and one paid in credit go to a person; a free seat and one mid-checkout are owed nothing.
 */
async function classWithSeats() {
  const cls = await seedClassUnderWay(await seedHost(), SHAPE);
  const card = await seatClassBuyer(cls, SHAPE);
  const org = await prisma.organization.create({
    data: {
      name: "db-tier",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
  });
  const sponsored = await seatClassBuyer(cls, SHAPE);
  await prisma.payment.update({
    where: { id: sponsored.paymentId },
    data: {
      paymentIntent: `org_dbtier_${randomUUID()}`,
      organizationId: org.id,
    },
  });
  const unlinked = await seatClassBuyer(cls, SHAPE);
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId: unlinked.paymentId },
    data: { paymentId: null },
  });
  const held = await seatClassBuyer(cls, SHAPE);
  await prisma.appointmentParticipant.updateMany({
    where: { paymentId: held.paymentId },
    data: { status: "HELD" },
  });
  const credit = await seatClassBuyer(cls, { ...SHAPE, price: 0 });
  await prisma.payment.update({
    where: { id: credit.paymentId },
    data: {
      paymentIntent: `free_dbtier_${randomUUID()}`,
      originalAmountPaise: BigInt(SHAPE.price),
    },
  });
  await seatClassBuyer(cls, { ...SHAPE, price: 0 });
  await seatClassBuyer(cls, SHAPE, { unpaid: true });
  return { ...cls, cardPaymentId: card.paymentId };
}

describe("voiding a group session", () => {
  it("a class session: refused without REFUND before anything is written, and told how many paid seats it can refund", async () => {
    const cls = await classWithSeats();
    const held = cls.occurrenceIds[0];

    expect(await (await previewOutcome(request(), at(held))).json()).toEqual({
      refundedSeats: 3,
      reviewSeats: 2,
    });
    const refused = await setOutcome(
      request({ outcome: "PLATFORM_OUTAGE" }),
      at(held),
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      code: "CONFIRM_WORD_REQUIRED",
    });
    expect(await sessionOf(held)).toMatchObject({
      completionStatus: "COMPLETED",
      outcome: null,
    });
    expect(await auditRows(held)).toBe(0);

    const voided = await setOutcome(
      request({ outcome: "PLATFORM_OUTAGE", confirm: "REFUND" }),
      at(held),
    );
    expect(voided.status).toBe(200);
    expect((await sessionOf(held)).completionStatus).toBe("VOIDED");
    // Giving the session back as held refunds nobody, so it asks for no word.
    expect(
      (await setOutcome(request({ outcome: "HELD" }), at(held))).status,
    ).toBe(200);
  });

  it("the counts are what the settle job then does: three refunds and two items for a person", async () => {
    const cls = await classWithSeats();
    const id = cls.occurrenceIds[0];
    const windowOver = new Date(Date.now() - 15 * 24 * HOUR_MS);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: windowOver,
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: windowOver,
      },
    });
    const impact = await (await previewOutcome(request(), at(id))).json();

    const settled = await settleCancelledSessionForOne(id);
    const review = await prisma.systemEvent.count({
      where: {
        OR: [
          { correlationId: { startsWith: `held-paid-seat:${id}:` } },
          {
            correlationId: { startsWith: "partial-credit:" },
            context: { path: ["occurrenceId"], equals: id },
          },
        ],
      },
    });
    expect(impact).toEqual({
      refundedSeats: settled.refunded,
      reviewSeats: review,
    });
    expect([settled.refunded, review]).toEqual([3, 2]);
  });

  it("leaves out a seat whose same session was already refunded, as the settle job does", async () => {
    const cls = await classWithSeats();
    const id = cls.occurrenceIds[0];
    await prisma.refund.create({
      data: {
        paymentId: cls.cardPaymentId,
        amountPaise: BigInt(SHAPE.price / SHAPE.sessions),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: `incident:dbtier:${id}:${cls.cardPaymentId}`,
        paymentGateway: "RAZORPAY",
      },
    });
    const windowOver = new Date(Date.now() - 15 * 24 * HOUR_MS);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: windowOver,
        outcome: "PLATFORM_OUTAGE",
        outcomeAt: windowOver,
      },
    });
    const impact = await (await previewOutcome(request(), at(id))).json();

    expect((await settleCancelledSessionForOne(id)).refunded).toBe(2);
    expect(impact).toEqual({ refundedSeats: 2, reviewSeats: 2 });
  });

  it("a webinar nobody paid for says no seat can be refunded, and still asks", async () => {
    const webinar = await seedWebinar({
      capacity: 10,
      startsAt: new Date(Date.now() - 5 * HOUR_MS),
    });
    const [{ id }] = await prisma.appointmentOccurrence.findMany({
      where: { appointmentId: webinar.appointmentId },
      select: { id: true },
    });
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: { completionStatus: "COMPLETED" },
    });
    expect(await (await previewOutcome(request(), at(id))).json()).toEqual({
      refundedSeats: 0,
      reviewSeats: 0,
    });
    expect(
      (await setOutcome(request({ outcome: "HOST_ABSENT" }), at(id))).status,
    ).toBe(400);
    expect((await sessionOf(id)).completionStatus).toBe("COMPLETED");
  });

  it("confirming a parked class void starts the same refunds, so it asks too", async () => {
    const cls = await classWithSeats();
    const id = cls.occurrenceIds[0];
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        completionStatus: "VOIDED",
        voidedAt: new Date(),
        outcome: "HOST_ABSENT",
        outcomeAt: new Date(),
      },
    });
    const refused = await confirmOutcome(
      request({ outcome: "HOST_ABSENT" }),
      at(id),
    );
    expect(refused.status).toBe(400);
    expect((await sessionOf(id)).outcomeConfirmedAt).toBeNull();
    expect(await auditRows(id)).toBe(0);
    const confirmed = await confirmOutcome(
      request({ outcome: "HOST_ABSENT", confirm: "REFUND" }),
      at(id),
    );
    expect(confirmed.status).toBe(200);
    expect((await sessionOf(id)).outcomeConfirmedAt).not.toBeNull();
  });
});

it("declaring an incident without REFUND stores no window", async () => {
  const startsAt = new Date(Date.now() - 3 * HOUR_MS).toISOString();
  const endsAt = new Date(Date.now() - 2 * HOUR_MS).toISOString();
  const refused = await declare(request({ startsAt, endsAt }), {
    params: Promise.resolve({}),
  });
  expect(refused.status).toBe(400);
  expect(await prisma.platformIncident.count({ where: { startsAt } })).toBe(0);
});

describe("banning or suspending a person", () => {
  const impactOf = async (userId: string) =>
    (
      await cancelImpact(request(), { params: Promise.resolve({ userId }) })
    ).json();

  it("counts what they host and what they booked, never a class they only co-present", async () => {
    const host = await seedHost();
    const cls = await seedClassUnderWay(host, SHAPE);
    const learner = await seatClassBuyer(cls, SHAPE);
    const coPresenter = await acceptedCoInstructor(cls.classId);

    expect(await impactOf(host.userId)).toEqual({ booked: 0, hosted: 1 });
    expect(await impactOf(learner.userId)).toEqual({ booked: 1, hosted: 0 });
    expect(await impactOf(coPresenter.userId)).toEqual({
      booked: 0,
      hosted: 0,
    });
  });

  it.each(["USER_BANNED", "USER_SUSPENDED"])(
    "%s without CANCEL decides nothing and writes no audit row",
    async (actionType) => {
      const webinar = await seedWebinar();
      const { buyer } = await seedHeldSeat(webinar, {
        status: "SUCCEEDED",
        expiresAt: null,
      });
      const report = await prisma.moderationReport.create({
        data: {
          type: "PROFILE",
          reason: "HARASSMENT",
          reportedById: buyer.userId,
          targetUserId: webinar.host.userId,
        },
      });
      const refused = await moderate(
        request({ actionType, suspensionDays: 7 }),
        { params: Promise.resolve({ reportId: report.id }) },
      );
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        code: "CONFIRM_WORD_REQUIRED",
      });
      expect(
        await prisma.user.findUniqueOrThrow({
          where: { id: webinar.host.userId },
          select: { banned: true },
        }),
      ).toEqual({ banned: false });
      expect(
        await prisma.moderationReport.findUniqueOrThrow({
          where: { id: report.id },
          select: { status: true },
        }),
      ).toEqual({ status: "PENDING" });
      expect(await auditRows(report.id)).toBe(0);
    },
  );
});
