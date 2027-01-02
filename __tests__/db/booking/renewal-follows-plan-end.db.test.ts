/**
 * A renewal starts when the plan it renews ends, on Postgres. That end can move later after the renewal was ordered
 * or paid: whatever moves it moves the renewal too, and a buyer who was shown the earlier start is asked again.
 * The old plan ends on day 20 here, and each week added moves that to day 27.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { gate, HOUR_MS, type SeededLearner } from "./harness";
import { postCheckout } from "./harness-checkout-route";
import { seedBuyer } from "./harness-host";
import { days, dayStart, plan, range } from "./harness-plan-start";
import { seedCardPayment } from "./harness-plans";
import { sessionUser } from "./harness-session";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).consentGrantedMock(),
);
/** Parks the allocator at the top of its write transaction, its times chosen. */
const allocatorGate = vi.hoisted(() => ({
  current: null as { park: () => Promise<void> } | null,
}));
vi.mock("../../../lib/booking/allocation/guards", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/allocation/guards")
  >("../../../lib/booking/allocation/guards");
  return {
    ...actual,
    guardAllocationInTx: async (
      ...args: Parameters<typeof actual.guardAllocationInTx>
    ) => {
      const parked = allocatorGate.current;
      allocatorGate.current = null;
      await parked?.park();
      return actual.guardAllocationInTx(...args);
    },
  };
});

import { POST as checkout } from "../../../app/api/checkout/route";
import { allocate } from "../../../lib/booking/allocation";
import { applyDisputeVerdictToBooking } from "../../../lib/booking/dispute-freeze";
import { applyPlanNoShowTx } from "../../../lib/booking/plan-no-show";
import { extendPlanForIncident } from "../../../lib/booking/platform-incidents";
import {
  mentorshipEntitlement,
  soldTermsOf,
} from "../../../lib/booking/entitlement";
import { dropSessionToPlan } from "../../../lib/booking/session-drop";
import { returnSessionToPlan } from "../../../lib/booking/session-return";
import { resolvePayPage } from "../../../lib/payments/pay-page";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";

const { createPaymentIntent } =
  (await import("../../../lib/payments/index")) as unknown as {
    createPaymentIntent: Mock;
  };
beforeEach(() => createPaymentIntent.mockClear());

const DAY_MS = 24 * HOUR_MS;

/** A learner with a paid plan that ends on day 20 and meets on days 5 and 6, and the pages they renew it from. */
async function runningPlan() {
  const offer = await plan(range(1, 90));
  const buyer = await seedBuyer();
  const old = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: offer.planId,
      status: "APPROVED",
      requestedById: buyer.learnerProfileId,
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: new Date(days[0] - 8 * DAY_MS),
      schedulingPeriodEndsAt: new Date(days[0] - DAY_MS),
      schedulingTimezone: "Asia/Kolkata",
      planEndsAt: new Date(days[20]),
      sessionsPerWeek: 5,
      sessionMinutes: 60,
      sessionsTotal: 2,
    },
  });
  const appointment = await prisma.appointment.create({
    data: {
      appointmentType: "MENTORSHIP",
      mentorshipId: old.id,
      occurrences: {
        create: [5, 6].map((day, i) => ({
          ordinal: i + 1,
          startsAt: new Date(days[day] + 10 * HOUR_MS),
          endsAt: new Date(days[day] + 11 * HOUR_MS),
          isTentative: false,
          expertProfileId: offer.host.expertProfileId,
        })),
      },
    },
    include: { occurrences: { orderBy: { ordinal: "asc" } } },
  });
  const oldPayment = await seedCardPayment(
    buyer.userId,
    appointment.id,
    750_000,
  );
  const ofOld = {
    appointmentId: appointment.id,
    occurrenceId: appointment.occurrences[0].id,
  };
  const drop = () =>
    dropSessionToPlan({
      ...ofOld,
      actorUserId: offer.host.userId,
      expertProfileId: offer.host.expertProfileId,
      acceptsStrike: false,
    });
  return {
    offer,
    buyer,
    old,
    ofOld,
    otherOccurrenceId: appointment.occurrences[1].id,
    oldPaymentId: oldPayment.id,
    drop,
    /** The renewal page with the start it shows; each press sends the same body and key. */
    page: (startsOn: number | null) =>
      payButton(buyer, offer.planId, old.id, startsOn),
    renewal: () =>
      prisma.mentorship.findFirst({
        where: { renewedFromMentorshipId: old.id },
        select: {
          id: true,
          status: true,
          schedulingPeriodStartsAt: true,
          schedulingPeriodEndsAt: true,
          planEndsAt: true,
        },
      }),
  };
}

function payButton(
  buyer: SeededLearner,
  planId: string,
  renewsMentorshipId: string,
  startsOn: number | null,
) {
  const body = {
    appointmentType: "MENTORSHIP",
    planId,
    paymentGateway: "RAZORPAY",
    clientIdempotencyKey: `renew-${randomUUID()}`,
    consumerStateCode: "29",
    renewsMentorshipId,
    ...(startsOn === null
      ? {}
      : { schedulingPeriodStartsAt: dayStart(startsOn) }),
  };
  return async () => {
    sessionUser.current = {
      id: buyer.userId,
      role: "LEARNER",
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: null,
      name: "Buyer",
    };
    const res = await postCheckout(checkout, body);
    return { status: res.status, body: await res.json() };
  };
}

const capture = async (buyer: SeededLearner, planId: string, id: string) => {
  const order = await prisma.payment.findUniqueOrThrow({
    where: { paymentIntent: id },
  });
  return handlePaymentSuccess(
    id,
    {
      appointmentId: "pending",
      userId: buyer.userId,
      appointmentType: "MENTORSHIP",
      planId,
    },
    Number(order.amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );
};

const from = (day: number) => ({
  schedulingPeriodStartsAt: new Date(days[day]),
  schedulingPeriodEndsAt: new Date(days[day + 7]),
  planEndsAt: new Date(days[day + 28]),
});
/** The refusal the page answers with the later start, and why it is later. */
const askedAgain = (day: number) => ({
  status: 409,
  body: {
    code: "PLAN_START_MOVED",
    nextStartsAt: dayStart(day),
    afterRenewedPlan: true,
  },
});

describe("an unpaid renewal order for day 20", () => {
  it("moves with the old plan's end: the buyer is asked again, then pays the same order for day 27", async () => {
    const { page, drop, renewal, buyer, offer } = await runningPlan();
    const press = page(20);
    const first = await press();
    expect(first.status).toBe(200);
    expect(await renewal()).toMatchObject(from(20));

    await drop();
    expect(await renewal()).toMatchObject({ ...from(27), status: "PENDING" });
    // The page of an unfinished payment shows the new start as well.
    expect(
      await resolvePayPage(first.body.paymentId, buyer.userId),
    ).toMatchObject({
      kind: "open",
      summary: { planStart: { at: new Date(days[27]), zone: "Asia/Kolkata" } },
    });
    // The same key, and a new tab that still shows day 20.
    expect(await press()).toMatchObject(askedAgain(27));
    expect(await page(20)()).toMatchObject(askedAgain(27));
    const orderId = first.body.paymentIntent.id;
    expect(await page(27)()).toMatchObject({ status: 200, body: { orderId } });
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);

    await capture(buyer, offer.planId, orderId);
    expect(await renewal()).toMatchObject({ ...from(27), status: "PENDING" });
  }, 60_000);

  it("pays for the moved window when the payment was already on its way, in any order with the drop", async () => {
    for (let round = 0; round < 3; round += 1) {
      const { page, drop, renewal, buyer, offer } = await runningPlan();
      const first = await page(20)();
      const orderId = first.body.paymentIntent.id;
      await Promise.all([capture(buyer, offer.planId, orderId), drop()]);
      expect(await renewal()).toMatchObject({ ...from(27), status: "PENDING" });
      expect(
        await prisma.payment.findUniqueOrThrow({
          where: { paymentIntent: orderId },
          select: { paymentStatus: true },
        }),
      ).toEqual({ paymentStatus: "SUCCEEDED" });
    }
  }, 90_000);

  it("is not handed back from an end that moved without it, also to a page that names no start", async () => {
    const { page, old } = await runningPlan();
    const press = page(null);
    expect((await press()).status).toBe(200);
    await prisma.mentorship.update({
      where: { id: old.id },
      data: { planEndsAt: new Date(days[27]) },
    });
    expect(await press()).toMatchObject(askedAgain(27));
  }, 60_000);
});

describe("a renewal page that shows day 20", () => {
  it("asks again once the old plan ends on day 27, and sells that start", async () => {
    const { page, drop, renewal } = await runningPlan();
    await drop();
    expect(await page(20)()).toMatchObject(askedAgain(27));
    expect(createPaymentIntent).not.toHaveBeenCalled();
    expect(await renewal()).toBeNull();
    expect((await page(27)()).status).toBe(200);
    expect(await renewal()).toMatchObject(from(27));
  }, 60_000);

  it("is refused in the commit when the end moves while the order is made", async () => {
    const { page, drop, renewal } = await runningPlan();
    createPaymentIntent.mockImplementationOnce(async () => {
      await drop();
      return { id: `order_${randomUUID()}`, client_secret: null };
    });
    expect(await page(20)()).toMatchObject(askedAgain(27));
    expect(await renewal()).toBeNull();
  }, 60_000);

  it("never overlaps the old plan when both commit at the same moment", async () => {
    for (let round = 0; round < 4; round += 1) {
      const { page, drop, renewal, old } = await runningPlan();
      const atCommit = gate();
      createPaymentIntent.mockImplementationOnce(async () => {
        atCommit.open();
        return { id: `order_${randomUUID()}`, client_secret: null };
      });
      await Promise.all([page(20)(), atCommit.park().then(drop)]);
      const { planEndsAt } = await prisma.mentorship.findUniqueOrThrow({
        where: { id: old.id },
      });
      expect(planEndsAt).toEqual(new Date(days[27]));
      const made = await renewal();
      if (made) expect(made).toMatchObject(from(27));
    }
  }, 120_000);
});

describe("a paid renewal", () => {
  async function paidRenewal() {
    const run = await runningPlan();
    const first = await run.page(20)();
    await capture(run.buyer, run.offer.planId, first.body.paymentIntent.id);
    const { id } = (await run.renewal())!;
    return { ...run, renewalId: id };
  }
  type Run = Awaited<ReturnType<typeof paidRenewal>>;
  const voidedByTheExpert = (run: Run) =>
    prisma.appointmentOccurrence.update({
      where: { id: run.ofOld.occurrenceId },
      data: {
        completionStatus: "VOIDED",
        voidedAt: new Date(),
        outcome: "HOST_ABSENT",
        outcomeAt: new Date(),
        outcomeConfirmedAt: new Date(),
      },
    });

  it.each<[string, number, (run: Run) => Promise<unknown>]>([
    ["the expert drops a session", 27, (run) => run.drop()],
    [
      "the learner returns a session",
      27,
      (run) =>
        returnSessionToPlan({
          ...run.ofOld,
          actorUserId: run.buyer.userId,
          learnerProfileId: run.buyer.learnerProfileId,
        }),
    ],
    [
      "the expert's absence is confirmed",
      27,
      async (run) => {
        await voidedByTheExpert(run);
        await prisma.$transaction((tx) =>
          applyPlanNoShowTx(tx, {
            occurrenceId: run.ofOld.occurrenceId,
            now: new Date(),
            prior: "open",
          }),
        );
      },
    ],
    [
      "an outage gives a week back",
      27,
      (run) =>
        prisma.$transaction((tx) =>
          extendPlanForIncident(tx, run.old.id, new Date()),
        ),
    ],
    [
      "a dispute that paused the plan for 3 days is won",
      23,
      async (run) => {
        const now = new Date();
        await prisma.bookingStatusHistory.create({
          data: {
            entity: "MENTORSHIP",
            entityId: run.old.id,
            appointmentId: run.ofOld.appointmentId,
            fromStatus: "APPROVED",
            toStatus: "APPROVED",
            reason: "PAYMENT_DISPUTE_PAUSED",
            createdAt: new Date(now.getTime() - 3 * DAY_MS),
          },
        });
        await prisma.$transaction((tx) =>
          applyDisputeVerdictToBooking(tx, {
            paymentId: run.oldPaymentId,
            disputeRowId: randomUUID(),
            settledAs: "won",
            now,
          }),
        );
      },
    ],
  ])(
    "with no session yet starts later when %s (day %i)",
    async (_what, day, extend) => {
      const run = await paidRenewal();
      await extend(run);
      expect(await run.renewal()).toMatchObject({
        ...from(day),
        status: "PENDING",
      });
    },
    60_000,
  );

  describe("with its first sessions set", () => {
    async function placedRenewal() {
      const run = await paidRenewal();
      expect(
        await allocate({
          eventType: "mentorship",
          eventId: run.renewalId,
          mode: "auto",
        }),
      ).toMatchObject({ success: true });
      const sessions = () =>
        prisma.appointmentOccurrence.findMany({
          where: { appointment: { mentorshipId: run.renewalId } },
          orderBy: { startsAt: "asc" },
          select: { startsAt: true, completionStatus: true },
        });
      return { ...run, sessions, placed: await sessions() };
    }
    const endsOn = (day: number) => ({
      ...from(20),
      planEndsAt: new Date(days[day]),
      status: "APPROVED",
    });

    it("keeps them, and ends a week later for each week the old plan got", async () => {
      const run = await placedRenewal();
      expect(run.placed.length).toBeGreaterThan(0);
      await run.drop();
      expect(await run.renewal()).toMatchObject(endsOn(55));
      await dropSessionToPlan({
        appointmentId: run.ofOld.appointmentId,
        occurrenceId: run.otherOccurrenceId,
        actorUserId: run.offer.host.userId,
        expertProfileId: run.offer.host.expertProfileId,
        acceptsStrike: false,
      });
      expect(await run.renewal()).toMatchObject(endsOn(62));
      expect(await run.sessions()).toEqual(run.placed);

      // The week added is a plan week like the others: sessions still owed can be set in it.
      const row = await prisma.mentorship.findUniqueOrThrow({
        where: { id: run.renewalId },
        include: {
          mentorshipPlan: true,
          appointment: { include: { occurrences: true } },
        },
      });
      const { cycle } = mentorshipEntitlement({
        ...soldTermsOf(row),
        occurrences: row.appointment?.occurrences ?? [],
        schedulingPeriodStartsAt: row.schedulingPeriodStartsAt,
        schedulingTimezone: row.schedulingTimezone,
        planEndsAt: row.planEndsAt,
        now: new Date(days[57]),
      });
      expect(cycle).toMatchObject({
        nextBatch: 5,
        windowEnd: new Date(days[62]),
      });
    }, 60_000);

    it("adds both weeks when two things move the old plan's end at the same moment", async () => {
      const run = await placedRenewal();
      await Promise.all([
        run.drop(),
        prisma.$transaction((tx) =>
          extendPlanForIncident(tx, run.old.id, new Date()),
        ),
      ]);
      const old = await prisma.mentorship.findUniqueOrThrow({
        where: { id: run.old.id },
      });
      expect(old.planEndsAt).toEqual(new Date(days[34]));
      expect(await run.renewal()).toMatchObject(endsOn(62));
    }, 60_000);

    it("takes its own renewal along: that one starts when this one now ends", async () => {
      const run = await placedRenewal();
      const next = payButton(run.buyer, run.offer.planId, run.renewalId, 48);
      expect((await next()).status).toBe(200);
      await run.drop();
      expect(
        await prisma.mentorship.findFirst({
          where: { renewedFromMentorshipId: run.renewalId },
        }),
      ).toMatchObject(from(55));
      expect(await next()).toMatchObject(askedAgain(55));
    }, 60_000);
  });

  it("moves also when its first day has passed with no session set", async () => {
    const run = await paidRenewal();
    const yesterday = new Date(Date.now() - DAY_MS);
    await prisma.mentorship.update({
      where: { id: run.old.id },
      data: { planEndsAt: yesterday },
    });
    await prisma.mentorship.update({
      where: { id: run.renewalId },
      data: { schedulingPeriodStartsAt: yesterday },
    });
    await voidedByTheExpert(run);
    const now = new Date();
    await prisma.$transaction((tx) =>
      applyPlanNoShowTx(tx, {
        occurrenceId: run.ofOld.occurrenceId,
        now,
        prior: "open",
      }),
    );
    expect(await run.renewal()).toMatchObject({
      schedulingPeriodStartsAt: new Date(now.getTime() + 7 * DAY_MS),
    });
  }, 60_000);

  it("takes no session before its new start from an expert who chose the times before it moved", async () => {
    const run = await paidRenewal();
    const parked = gate();
    allocatorGate.current = parked;
    const allocating = allocate({
      eventType: "mentorship",
      eventId: run.renewalId,
      mode: "auto",
    });
    await parked.arrived;
    await run.drop();
    parked.open();
    expect(await allocating).toMatchObject({
      success: false,
      errorCode: "RESCHEDULE_STATE_CHANGED",
    });
    expect(await run.renewal()).toMatchObject({
      ...from(27),
      status: "PENDING",
    });
  }, 60_000);
});
