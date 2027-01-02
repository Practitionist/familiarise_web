/**
 * A cancel for the organisation is no strike and names no expert; the active expert's own
 * is and does. The learner's refund is the same for every kind of booking, and their list
 * names the canceller of a webinar or class as the notice does.
 */
import { describe, expect, it, vi, type Mock } from "vitest";
import "../booking/harness-cancel-route";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).markupEmailMock(),
);
import { NextRequest } from "next/server";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { readAppointmentDetail } from "../../../lib/data/appointment-detail";
import { readLearnerEvents } from "../../../lib/data/learner-events-read";
import { mapLearnerEvents } from "../../../lib/appointments/map-learner";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedHost } from "../booking/harness";
import { shownCancelBody } from "../booking/harness-cancel-quote";
import {
  CLASS_UNDER_WAY,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { refundOnRowsEachTest } from "../booking/harness-refunds";
import { seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";
import { seedUser } from "../seed";
import {
  seedBookedOneToOne,
  seedOrgWithExpert,
  type SeededOrg,
} from "./harness-org";

refundOnRowsEachTest();

const { notifyAppointmentCancelled } =
  (await import("../../../lib/novu")) as unknown as {
    notifyAppointmentCancelled: Mock;
  };

interface Booking {
  org: SeededOrg;
  appointmentId: string;
  learnerUserId: string;
  /** What the learner gets back: everything they have not had, whatever the notice. */
  refundPaise: number;
  /** A 1:1's refund reason, which staff read, says whose cancel it was. */
  refundNamesSide?: true;
}

/** A 1:1 two hours ahead, where the learner's own cancel would not be refunded in full. */
async function oneToOne(kind: "consultation" | "mentorship"): Promise<Booking> {
  const org = await seedOrgWithExpert();
  const { appointmentId, learner } = await seedBookedOneToOne(
    org.host,
    org.orgId,
    { kind, startsAt: new Date(Date.now() + 2 * HOUR_MS) },
  );
  const paid = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { amountPaise: true },
  });
  return {
    org,
    appointmentId,
    learnerUserId: learner.userId,
    refundPaise: Number(paid.amountPaise),
    refundNamesSide: true,
  };
}

const BOOKINGS: Record<string, () => Promise<Booking>> = {
  consultation: () => oneToOne("consultation"),
  mentorship: () => oneToOne("mentorship"),
  webinar: async () => {
    const webinar = await seedWebinar();
    const org = await seedOrgWithExpert(webinar.host);
    await prisma.webinarPlan.update({
      where: { id: webinar.planId },
      data: { organizationId: org.orgId },
    });
    const seat = await seatClassBuyer(webinar, { price: 50_000, sessions: 1 });
    return {
      org,
      appointmentId: webinar.appointmentId,
      learnerUserId: seat.userId,
      refundPaise: 50_000,
    };
  },
  class: async () => {
    const host = await seedHost();
    const org = await seedOrgWithExpert(host);
    const cls = await seedClassUnderWay(host, CLASS_UNDER_WAY);
    await prisma.classPlan.updateMany({
      where: { classes: { some: { id: cls.classId } } },
      data: { organizationId: org.orgId },
    });
    const seat = await seatClassBuyer(cls, CLASS_UNDER_WAY);
    return {
      org,
      appointmentId: cls.appointmentId,
      learnerUserId: seat.userId,
      // Seven of the ten sessions are still to come.
      refundPaise: 7_000,
    };
  },
};

/** Cancels as `userId` with the refund their dialog shows, and reads back what the cancel recorded. */
async function cancelAs(
  booking: Booking,
  userId: string,
  expertProfileId: string | null,
) {
  const { appointmentId, org, learnerUserId } = booking;
  sessionUser.current = {
    id: userId,
    role: "USER",
    expertProfileId,
    learnerProfileId: null,
  };
  notifyAppointmentCancelled.mockClear();
  const response = await cancelRoute(
    new NextRequest(
      `http://localhost/api/appointments/${appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({
          reason: "EXPERT_UNAVAILABLE",
          ...(await shownCancelBody(appointmentId)),
        }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
  const [strikes, detail, refunds, email] = await Promise.all([
    prisma.systemEvent.count({
      where: {
        correlationId: `expert-reliability:${org.host.expertProfileId}`,
      },
    }),
    readAppointmentDetail(appointmentId),
    prisma.refund.findMany({
      where: { payment: { appointmentId } },
      select: { amountPaise: true, reason: true },
    }),
    prisma.emailOutbox.findFirstOrThrow({
      where: {
        emailType: "APPOINTMENT_CANCELLED",
        deliveryUserId: learnerUserId,
      },
      select: { htmlBody: true },
    }),
  ]);
  const learner = await prisma.learnerProfile.findUniqueOrThrow({
    where: { userId: learnerUserId },
    select: { id: true },
  });
  const listed = mapLearnerEvents(
    await readLearnerEvents(learner.id, { kind: "personal" }),
    new Date(),
  ).find((row) => row.kind === "WEBINAR" || row.kind === "CLASS");
  const bells = notifyAppointmentCancelled.mock.calls as unknown as [
    string[],
    { cancelledBy: string },
    object,
  ][];
  return {
    status: response.status,
    strikes,
    refundPaise: refunds.reduce((sum, r) => sum + Number(r.amountPaise), 0),
    refundSide: /, (\w+)-initiated\)$/.exec(refunds[0]?.reason ?? "")?.[1],
    page: detail?.appointment.statusHistory.find(
      (edge) => edge.toStatus === "CANCELLED",
    )?.by,
    listed: listed?.meta?.split(" by ")[1],
    bells: [...new Set(bells.map(([, payload]) => payload.cancelledBy))],
    // The learner hears it whatever their switches say.
    learnerBell: bells.find(([to]) => to.includes(learnerUserId))?.[2],
    email: /Hi [^<]*<\/p><p[^>]*>([^<]*) cancelled/.exec(email.htmlBody)?.[1],
  };
}

const toldAlways = (userId: string) =>
  expect.objectContaining({
    required: { kind: "CANCELLED_BY_HOST", recipients: [userId] },
  });

const forTheOrganisation = (booking: Booking) => ({
  status: 200,
  strikes: 0,
  refundPaise: booking.refundPaise,
  refundSide: booking.refundNamesSide && "organisation",
  page: "OTHER",
  listed: booking.refundNamesSide ? undefined : "the platform.",
  bells: ["system"],
  learnerBell: toldAlways(booking.learnerUserId),
  email: "Familiarise",
});

describe.each(Object.keys(BOOKINGS))("a %s", (kind) => {
  it("cancelled by a former expert who now runs the organisation is the organisation's cancel", async () => {
    const booking = await BOOKINGS[kind]();
    const { host, memberId } = booking.org;
    await prisma.orgMembership.update({
      where: { id: memberId },
      data: { role: "MAINTAINER", persona: null, expertProfileId: null },
    });

    expect(await cancelAs(booking, host.userId, host.expertProfileId)).toEqual(
      forTheOrganisation(booking),
    );
  });

  it("cancelled by any other manager reads the same", async () => {
    const booking = await BOOKINGS[kind]();
    const { userId } = await seedUser();
    await prisma.orgMembership.create({
      data: { userId, organizationId: booking.org.orgId, role: "MANAGER" },
    });

    expect(await cancelAs(booking, userId, null)).toEqual(
      forTheOrganisation(booking),
    );
  });

  it("cancelled by its active expert is a strike in the expert's name", async () => {
    const booking = await BOOKINGS[kind]();
    const { host } = booking.org;

    expect(await cancelAs(booking, host.userId, host.expertProfileId)).toEqual({
      status: 200,
      strikes: 1,
      refundPaise: booking.refundPaise,
      refundSide: booking.refundNamesSide && "expert",
      page: "EXPERT",
      listed: booking.refundNamesSide ? undefined : "the host.",
      bells: ["expert"],
      learnerBell: toldAlways(booking.learnerUserId),
      email: "Database tier expert",
    });
  });
});

/** A 1:1 that `payerOrgId` paid for, on the plan of an organisation or of an independent expert. */
async function fundedBy(booking: Booking, payerOrgId: string) {
  const { appointmentId } = booking;
  await prisma.appointment.update({
    where: { id: appointmentId },
    data: { organizationId: payerOrgId },
  });
  const payment = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true, amountPaise: true },
  });
  await prisma.$transaction([
    prisma.payment.update({
      where: { id: payment.id },
      data: { organizationId: payerOrgId },
    }),
    prisma.paymentLeg.deleteMany({ where: { paymentId: payment.id } }),
    prisma.paymentLeg.create({
      data: {
        paymentId: payment.id,
        source: "INVOICE_ACCRUAL",
        amountPaise: payment.amountPaise,
      },
    }),
  ]);
}

describe("a 1:1 the organisation paid for", () => {
  it.each([
    ["a sponsor, on another organisation's plan", false],
    ["a hybrid, on its own plan", true],
  ])(
    "cancelled by the owner of %s: the learner always hears it, by the organisation's name",
    async (_who, ownPlan) => {
      const booking = await oneToOne("consultation");
      const payer = ownPlan ? booking.org : await seedOrgWithExpert();
      await prisma.organization.update({
        where: { id: payer.orgId },
        data: { name: "Acme Learning" },
      });
      await fundedBy(booking, payer.orgId);

      const cancelled = await cancelAs(booking, payer.ownerUserId, null);

      expect(cancelled).toMatchObject({
        status: 200,
        strikes: 0,
        learnerBell: {
          required: {
            kind: "CANCELLED_BY_ORGANISATION",
            recipients: [booking.learnerUserId],
          },
        },
        email: "Acme Learning",
      });
      expect(notifyAppointmentCancelled).toHaveBeenCalledWith(
        expect.arrayContaining([booking.learnerUserId]),
        expect.objectContaining({ organizationName: "Acme Learning" }),
        expect.anything(),
      );
    },
  );

  it("cancelled by the host's manager when another organisation paid is the host's cancel", async () => {
    const booking = await oneToOne("consultation");
    await fundedBy(booking, (await seedOrgWithExpert()).orgId);

    expect(
      await cancelAs(booking, booking.org.ownerUserId, null),
    ).toMatchObject({
      learnerBell: toldAlways(booking.learnerUserId),
      email: "Familiarise",
    });
  });
});
