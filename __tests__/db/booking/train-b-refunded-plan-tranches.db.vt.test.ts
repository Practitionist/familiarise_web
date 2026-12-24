/**
 * A plan cut short by a session-count refund still pays its expert for every
 * session delivered, on real Postgres: once the sessions the buyer kept are
 * all delivered, completion stamps every tranche left, including the retained
 * part of the one the refund cut short, so none is stranded unreleasable.
 */
import { expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import { HOUR_MS, seedConsultee, seedHost } from "./harness";
import { seedCardPayment } from "./harness-plans";

// @react-email/render needs --experimental-vm-modules under Jest; the static markup is the same tree.
vi.mock("../../../lib/email/render", async () => {
  const { renderToStaticMarkup } =
    await vi.importActual<typeof import("react-dom/server")>(
      "react-dom/server",
    );
  return {
    renderEmail: async (element: import("react").ReactElement) => {
      const html = renderToStaticMarkup(element);
      return { html, text: html };
    },
  };
});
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
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).chatRevocationMock(),
);

import { autoCompleteAppointments } from "../../../scripts/appointments/auto-complete-appointments";

const DAY_MS = 24 * HOUR_MS;
const PRICE = 120_000;

/** 12 sessions at 4 a week (tranches of 4, 4, 4), 2 refunded, 10 delivered. */
async function seedRefundedPlan() {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const now = Date.now();
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Intensive",
      pricePaise: BigInt(PRICE),
      totalSessions: 12,
      sessionsPerWeek: 4,
      durationInMonths: 1,
      expertProfileId: host.expertProfileId,
    },
  });
  const subscription = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: plan.id,
      requestedById: buyer.learnerProfileId,
      status: "APPROVED",
      bookingSource: "DIRECT_CHECKOUT",
      sessionsTotal: 12,
      sessionsPerWeek: 4,
      sessionMinutes: 60,
      sessionsRefunded: 2,
      schedulingPeriodStartsAt: new Date(now - 25 * DAY_MS),
      schedulingPeriodEndsAt: new Date(now - 18 * DAY_MS),
      planEndsAt: new Date(now + 5 * DAY_MS),
      schedulingTimezone: "UTC",
    },
  });
  const appointment = await prisma.appointment.create({
    data: { appointmentType: "MENTORSHIP", mentorshipId: subscription.id },
  });
  for (let i = 0; i < 10; i++) {
    const startsAt = new Date(now - (11 - i) * DAY_MS - 3 * HOUR_MS);
    await prisma.appointmentOccurrence.create({
      data: {
        appointmentId: appointment.id,
        ordinal: i + 1,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HOUR_MS),
        isTentative: false,
        expertProfileId: host.expertProfileId,
        completionStatus: "COMPLETED",
        completedAt: startsAt,
      },
    });
  }
  const payment = await seedCardPayment(buyer.userId, appointment.id, PRICE);
  for (const cycleOrdinal of [0, 1, 2]) {
    await prisma.expertEarnings.create({
      data: {
        expertProfileId: host.expertProfileId,
        paymentId: payment.id,
        grossAmountPaise: BigInt(PRICE / 3),
        platformFeePaise: BigInt(8_000),
        expertSharePaise: BigInt(32_000),
        cycleOrdinal,
        status: "PENDING",
        holdUntilAt: null,
      },
    });
  }
  return { mentorshipId: subscription.id, paymentId: payment.id };
}

it("completion stamps every tranche once the sessions the buyer kept are delivered", async () => {
  const plan = await seedRefundedPlan();

  await autoCompleteAppointments();

  const sub = await prisma.mentorship.findUniqueOrThrow({
    where: { id: plan.mentorshipId },
  });
  expect(sub.status).toBe("COMPLETED");
  const tranches = await prisma.expertEarnings.findMany({
    where: { paymentId: plan.paymentId },
    orderBy: { cycleOrdinal: "asc" },
    select: { cycleOrdinal: true, holdUntilAt: true },
  });
  expect(tranches.map((t) => t.cycleOrdinal)).toEqual([0, 1, 2]);
  for (const t of tranches) expect(t.holdUntilAt).toBeInstanceOf(Date);
});
