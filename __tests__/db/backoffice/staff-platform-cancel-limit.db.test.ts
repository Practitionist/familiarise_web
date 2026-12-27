/**
 * A STAFF cancel of a whole booking, on real Postgres through the real door and the real cancel route: it is held to
 * ₹5,000 on one payment and ₹30,000 in 24 hours at exactly what the cancel gives back, in money or in referral credit,
 * and a refusal writes nothing. An admin is not held, and an expert's own cancel counts against nobody.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { rollingRefundPaise } from "../../../lib/support/money-policy";
import { seedUser } from "../seed";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";
import {
  hostCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import { shownCancelBody } from "../booking/harness-cancel-quote";
import { opsAdmin } from "../booking/harness-edges";
import {
  refundedPaise,
  refundOnRowsEachTest,
} from "../booking/harness-refunds";
import { spendReferralCredit } from "../booking/harness-seat-leave";
import { payInCredit, seedLivePlan } from "../booking/harness-plan-sessions";
import { seedHeldSeat, seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";

vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).authAsSessionUser()),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: opsAdmin.id, role: opsAdmin.role },
      session: { createdAt: new Date() },
    },
  }),
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/backoffice/money-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyBudgetMock(),
);
vi.mock("../../../lib/backoffice/maintenance-gate", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).moneyDoorsOpenMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { POST as cancelDoor } from "../../../app/api/staff/appointments/[appointmentId]/cancel/route";

refundOnRowsEachTest();

const LIMIT = 500_000;

/** Signs in a fresh operator, for the door and for the cancel route behind it. */
async function as(role: "STAFF" | "ADMIN") {
  const { userId } = await seedUser(role);
  Object.assign(opsAdmin, { id: userId, role });
  sessionUser.current = {
    id: userId,
    role,
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    name: "Ops",
  };
  sessionUser.privileged = true;
}
beforeEach(() => as("STAFF"));

/** Confirms the figures the cancel dialog shows this operator now, or only the `money` when it leaves the credit out. */
async function cancel(appointmentId: string, money?: number) {
  const res = await cancelDoor(
    new NextRequest("https://db-tier.invalid/api", {
      method: "POST",
      body: JSON.stringify({
        reason: "Both sides asked us to",
        confirm: "CANCEL",
        cancellationReason: "OTHER",
        expectedRefundPaise: 0,
        ...(money === undefined
          ? await shownCancelBody(appointmentId)
          : { expectedRefundPaise: money }),
      }),
    }),
    { params: Promise.resolve({ appointmentId }) },
  );
  const { code } = (await res.json()) as { code?: string };
  return { status: res.status, code };
}
const CANCELLED = { status: 200, code: undefined };
const counted = () => rollingRefundPaise(prisma, opsAdmin.id, new Date());

/** Everything the cancel could write about the booking, its notices included. */
const rowsOf = async (appointmentId: string): Promise<unknown> =>
  JSON.parse(
    JSON.stringify({
      booking: await prisma.appointment.findUniqueOrThrow({
        where: { id: appointmentId },
        relationLoadStrategy: "join",
        include: {
          occurrences: { orderBy: { ordinal: "asc" } },
          participants: { orderBy: { id: "asc" } },
          payments: { orderBy: { id: "asc" }, include: { refunds: true } },
          consultation: true,
          webinar: true,
          class: true,
        },
      }),
      history: await prisma.bookingStatusHistory.count(),
      bells: await prisma.notificationOutbox.count(),
      emails: await prisma.emailOutbox.count(),
    }),
  );

/** Eight sessions at `share` each, two delivered: a cancel gives each seat back six. */
async function classAt(share: number, seats: number) {
  const shape = { price: 8 * share, sessions: 8, delivered: 2 };
  const host = await seedHost();
  const cls = await seedClassUnderWay(host, shape);
  const paymentIds: string[] = [];
  for (let i = 0; i < seats; i += 1)
    paymentIds.push((await seatClassBuyer(cls, shape)).paymentId);
  return { ...cls, host, paymentIds };
}

/** Turns a paid booking into one paid wholly in `paise` of referral credit. */
async function paidInCredit(paymentId: string, paise: number) {
  const { userId } = await prisma.$transaction(async (tx) => {
    await tx.paymentLeg.deleteMany({ where: { paymentId } });
    return tx.payment.update({
      where: { id: paymentId },
      data: {
        amountPaise: BigInt(0),
        paymentIntent: `free_dbtier_${randomUUID()}`,
      },
    });
  });
  await spendReferralCredit(userId, paymentId, paise);
}

async function callAhead(amount: number) {
  const startsAt = futureAt(6, 9);
  const booking = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED", expiresAt: null, amount },
    },
  );
  return { ...booking, paymentId: booking.payment!.id };
}

describe("a class part-way through", () => {
  it("counts what each learner gets back, not what they paid", async () => {
    // Each paid ₹6,400 and gets ₹4,800 back.
    const cls = await classAt(80_000, 2);

    expect(await cancel(cls.appointmentId)).toEqual(CANCELLED);

    for (const id of cls.paymentIds)
      expect(await refundedPaise(id)).toBe(480_000);
    expect(await counted()).toBe(960_000);
  });

  it("counts a session cancelled earlier in what the cancel gives back, once", async () => {
    const cls = await classAt(80_000, 1);
    await prisma.appointmentOccurrence.update({
      where: { id: cls.occurrenceIds[2] },
      data: { completionStatus: "CANCELLED", hostCancelledAt: new Date() },
    });

    expect(await cancel(cls.appointmentId)).toEqual(CANCELLED);
    expect(await counted()).toBe(await refundedPaise(cls.paymentIds[0]));
  });

  it("is refused across all its learners above ₹30,000 with nothing changed; an admin may do it", async () => {
    const cls = await classAt(80_000, 7);
    const before = await rowsOf(cls.appointmentId);

    expect(await cancel(cls.appointmentId)).toEqual({
      status: 403,
      code: "STAFF_DAILY_LIMIT",
    });
    expect(await rowsOf(cls.appointmentId)).toEqual(before);
    expect(await counted()).toBe(0);

    await as("ADMIN");
    expect(await cancel(cls.appointmentId)).toEqual(CANCELLED);
  });

  it("two cancels sent together that don't both fit: one goes, the other changes nothing", async () => {
    const classes = [await classAt(80_000, 4), await classAt(80_000, 4)];

    const answers = await Promise.all(
      classes.map((c) => cancel(c.appointmentId)),
    );

    expect(answers.map((a) => a.status).sort()).toEqual([
      200,
      expect.any(Number),
    ]);
    const refused = answers.findIndex((a) => a.status !== 200);
    expect(["STAFF_REFUND_IN_PROGRESS", "STAFF_DAILY_LIMIT"]).toContain(
      answers[refused].code,
    );
    for (const id of classes[refused].paymentIds)
      expect(await refundedPaise(id)).toBe(0);
    expect(await counted()).toBe(4 * 480_000);
  });

  it("cancelled by its own expert counts against nobody", async () => {
    const { id } = opsAdmin;
    const cls = await classAt(80_000, 7);
    expect((await hostCancels(cls.host, cls.appointmentId)).status).toBe(200);
    expect(await rollingRefundPaise(prisma, id, new Date())).toBe(0);
  });
});

describe("a booking paid in referral credit", () => {
  it("counts the credit a cancelled call gives back, and is refused above ₹5,000 with nothing changed", async () => {
    const [within, above] = [await callAhead(LIMIT), await callAhead(LIMIT)];
    await paidInCredit(within.paymentId, LIMIT);
    await paidInCredit(above.paymentId, LIMIT + 1);

    expect(await cancel(within.appointmentId)).toEqual(CANCELLED);
    expect(await counted()).toBe(LIMIT);

    const before = await rowsOf(above.appointmentId);
    expect(await cancel(above.appointmentId)).toEqual({
      status: 403,
      code: "ADMIN_REQUIRED",
    });
    expect(await rowsOf(above.appointmentId)).toEqual(before);
    expect(await counted()).toBe(LIMIT);
  });

  it("counts credit by what the cancel gives back, though the request doesn't say", async () => {
    // One session was held, so the ₹6,000 of credit doesn't come back by itself.
    const started = await seedLivePlan([futureAt(-3, 9), futureAt(6, 9)]);
    await payInCredit(started);
    await prisma.appointmentOccurrence.update({
      where: { id: started.occurrenceIds[0] },
      data: { completionStatus: "COMPLETED" },
    });
    expect(await cancel(started.appointmentId, 0)).toEqual(CANCELLED);
    expect(await counted()).toBe(0);

    const whole = await seedLivePlan([futureAt(6, 9), futureAt(8, 9)]);
    await payInCredit(whole);
    expect(await cancel(whole.appointmentId, 0)).toEqual({
      status: 403,
      code: "ADMIN_REQUIRED",
    });
  });

  it("counts a webinar's credit seat beside the ones paid by card", async () => {
    const webinar = await seedWebinar();
    const seat = () =>
      seedHeldSeat(webinar, {
        status: "SUCCEEDED",
        expiresAt: null,
        pricePaise: 300_000,
      });
    await seat();
    await paidInCredit((await seat()).payment.id, 300_000);

    expect(await cancel(webinar.appointmentId)).toEqual(CANCELLED);
    expect(await counted()).toBe(600_000);
  });
});
