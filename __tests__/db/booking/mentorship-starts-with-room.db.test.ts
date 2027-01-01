/**
 * A mentorship starts in the first week its expert has free time in, on Postgres: the allocator opens week 2
 * only after week 1, so a plan sold with an empty first week could place nothing and was refunded after 48 hours.
 * The buyer's own unpaid order for the plan is replaced or resumed, never held against them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { HOUR_MS, type SeededLearner } from "./harness";
import { seedBuyer } from "./harness-host";
import { seedWalletMember } from "./harness-overage";
import { days, dayStart, plan, range } from "./harness-plan-start";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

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
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);

import { allocate } from "../../../lib/booking/allocation";
import { handleCheckout } from "../../../lib/payments/checkout";
import { createPaymentIntent } from "../../../lib/payments/index";
import {
  handlePaymentFailure,
  handlePaymentSuccess,
} from "../../../lib/payments/webhooks/handlers";

refundOnRowsEachTest();
// An organisation pays only while the platform is registered for GST.
beforeEach(() => {
  vi.stubEnv("PLATFORM_GSTIN", "06AAFCF1234Q1ZN");
  vi.mocked(createPaymentIntent).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

const buy = (
  buyer: SeededLearner,
  planId: string,
  over: {
    schedulingPeriodStartsAt?: string;
    acceptedUnplacedSessions?: number;
    organizationId?: string;
    renewsMentorshipId?: string;
    planTermsShown?: typeof SHOWN;
  } = {},
) =>
  handleCheckout(
    {
      appointmentType: "MENTORSHIP",
      planId,
      paymentGateway: "RAZORPAY",
      clientIdempotencyKey: `start-${randomUUID()}`,
      consumerStateCode: "29",
      ...over,
    },
    buyer.userId,
  );
/** A finished plan of this buyer, which ends on day 2. */
async function endedPlan(buyer: SeededLearner, planId: string) {
  const { id } = await prisma.mentorship.create({
    data: {
      mentorshipPlanId: planId,
      status: "COMPLETED",
      requestedById: buyer.learnerProfileId,
      bookingSource: "DIRECT_CHECKOUT",
      schedulingPeriodStartsAt: new Date(days[0] - 28 * 24 * HOUR_MS),
      schedulingPeriodEndsAt: new Date(days[0]),
      planEndsAt: new Date(days[2]),
    },
  });
  return id;
}

/** An organisation whose wallet pays any plan of this buyer. */
async function orgPaying(buyer: SeededLearner) {
  const { orgId } = await seedWalletMember(buyer.userId, 10_000_000);
  await prisma.program.updateMany({
    where: { contract: { organizationId: orgId } },
    data: { coveredPlanTypes: [] },
  });
  return orgId;
}

const refusal = (checkout: Promise<unknown>) =>
  checkout.then(
    () => null,
    (error: unknown) => error,
  );
const plansOf = (buyer: SeededLearner) =>
  prisma.mentorship.findMany({
    where: { requestedById: buyer.learnerProfileId },
    orderBy: { createdAt: "asc" },
  });
const order = (paymentIntent: string) =>
  prisma.payment.findUniqueOrThrow({
    where: { paymentIntent },
    select: { id: true, paymentStatus: true, amountPaise: true },
  });
const capture = async (buyer: SeededLearner, planId: string, id: string) =>
  handlePaymentSuccess(
    id,
    {
      appointmentId: "pending",
      userId: buyer.userId,
      appointmentType: "MENTORSHIP",
      planId,
    },
    Number((await order(id)).amountPaise),
    undefined,
    { captureTime: { kind: "signed_event", at: new Date() } },
  );

describe("an expert full for the first week and free for the next three", () => {
  it("is not sold from today; from the first free week every session gets a time as its week opens", async () => {
    const { planId } = await plan(range(7, 40));
    const buyer = await seedBuyer();

    expect(await refusal(buy(buyer, planId))).toMatchObject({
      httpStatus: 409,
      code: "PLAN_START_MOVED",
      nextStartsAt: dayStart(7),
    });
    // Ticking the box buys no earlier start.
    expect(
      await refusal(buy(buyer, planId, { acceptedUnplacedSessions: 20 })),
    ).toMatchObject({ code: "PLAN_START_MOVED" });
    expect(createPaymentIntent).not.toHaveBeenCalled();
    expect(await plansOf(buyer)).toEqual([]);

    const sold = await buy(buyer, planId, {
      schedulingPeriodStartsAt: dayStart(7),
    });
    const [held] = await plansOf(buyer);
    expect(held.schedulingPeriodStartsAt.toISOString()).toBe(dayStart(7));
    expect(held.schedulingPeriodEndsAt.toISOString()).toBe(dayStart(14));
    expect(held.planEndsAt?.toISOString()).toBe(dayStart(35));

    // Within the 48 hours, the expert can place the whole first week.
    await capture(buyer, planId, sold.paymentIntent.id);
    expect(
      await allocate({
        eventType: "mentorship",
        eventId: held.id,
        mode: "auto",
      }),
    ).toMatchObject({ success: true });
    expect(
      await prisma.appointmentOccurrence.count({
        where: {
          appointment: { mentorshipId: held.id },
          startsAt: { gte: dayStart(7), lt: dayStart(14) },
        },
      }),
    ).toBe(5);
  }, 60_000);

  it("decides again at Pay: a week that filled meanwhile moves the start once more, before any order", async () => {
    const { planId, close } = await plan([8, ...range(15, 45)]);
    const buyer = await seedBuyer();
    await close(8);
    expect(
      await refusal(
        buy(buyer, planId, { schedulingPeriodStartsAt: dayStart(7) }),
      ),
    ).toMatchObject({
      code: "PLAN_START_MOVED",
      nextStartsAt: dayStart(14),
    });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  }, 30_000);

  it("holds for a free plan and one an organisation pays for", async () => {
    const free = await plan(range(7, 40), 0);
    const buyer = await seedBuyer();
    expect(await refusal(buy(buyer, free.planId))).toMatchObject({
      code: "PLAN_START_MOVED",
    });

    const paid = await plan(range(7, 40));
    const member = await seedBuyer();
    const orgId = await orgPaying(member);
    expect(
      await refusal(buy(member, paid.planId, { organizationId: orgId })),
    ).toMatchObject({ code: "PLAN_START_MOVED" });
  }, 30_000);

  it("moves a renewal's start too, past the end of the plan it renews", async () => {
    const { planId } = await plan(range(12, 60));
    const buyer = await seedBuyer();
    const renewsMentorshipId = await endedPlan(buyer, planId);
    expect(
      await refusal(buy(buyer, planId, { renewsMentorshipId })),
    ).toMatchObject({
      code: "PLAN_START_MOVED",
      nextStartsAt: dayStart(9),
    });
    await buy(buyer, planId, {
      renewsMentorshipId,
      schedulingPeriodStartsAt: dayStart(9),
      // Days 12 to 15 of that week are free: four of its five sessions.
      acceptedUnplacedSessions: 1,
    });
    const held = (await plansOf(buyer)).find((p) => p.status === "PENDING");
    expect(held?.schedulingPeriodStartsAt.toISOString()).toBe(dayStart(9));
  }, 30_000);
});

it("a first week with some free time keeps its start, and counts the later weeks that open by date", async () => {
  // Two free days in week 1, none in week 2, all of weeks 3 and 4.
  const { planId } = await plan([2, 4, ...range(14, 27)]);
  const buyer = await seedBuyer();
  expect(await refusal(buy(buyer, planId))).toMatchObject({
    code: "ROOM_UNCONFIRMED",
    room: { fits: 12, needed: 20, weeks: 4 },
  });
}, 30_000);

describe("an expert with no free time on any start in reach", () => {
  const NONE =
    "This expert has no free time in the next 90 days. You can buy this plan once they open more hours.";

  it("is not sold, whoever pays and whatever is accepted, until hours open", async () => {
    const { planId, open } = await plan([]);
    const buyer = await seedBuyer();
    for (const acceptedUnplacedSessions of [undefined, 20]) {
      expect(
        await refusal(buy(buyer, planId, { acceptedUnplacedSessions })),
      ).toMatchObject({
        httpStatus: 409,
        code: "EXPERT_NO_FREE_TIME",
        message: `${NONE} You have not been charged.`,
      });
    }
    const free = await plan([], 0);
    expect(await refusal(buy(buyer, free.planId))).toMatchObject({
      code: "EXPERT_NO_FREE_TIME",
    });
    const orgId = await orgPaying(buyer);
    expect(
      await refusal(buy(buyer, planId, { organizationId: orgId })),
    ).toMatchObject({ code: "EXPERT_NO_FREE_TIME" });
    expect(createPaymentIntent).not.toHaveBeenCalled();
    expect(await plansOf(buyer)).toEqual([]);

    await open(range(1, 27));
    await buy(buyer, planId, { schedulingPeriodStartsAt: dayStart(1) });
    expect(await plansOf(buyer)).toHaveLength(1);
  }, 60_000);

  it("says so of the picked start only when there is free time before it", async () => {
    // Free in the next days; nothing from day 60 to the last start, day 90.
    const { planId } = await plan(range(1, 20));
    expect(
      await refusal(
        buy(await seedBuyer(), planId, {
          schedulingPeriodStartsAt: dayStart(60),
        }),
      ),
    ).toMatchObject({
      code: "EXPERT_NO_FREE_TIME",
      message: expect.stringMatching(
        /^This expert has no free time for a plan that starts on .+ or later\. Pick an earlier start date\. You have not been charged\.$/,
      ),
    });
  }, 30_000);

  it("refuses a renewal the same way", async () => {
    const { planId } = await plan([]);
    const buyer = await seedBuyer();
    const renewsMentorshipId = await endedPlan(buyer, planId);
    expect(
      await refusal(buy(buyer, planId, { renewsMentorshipId })),
    ).toMatchObject({ code: "EXPERT_NO_FREE_TIME" });
  }, 30_000);
});

/** The terms a checkout page shows of the plan in the harness. */
const SHOWN = {
  sessionsPerWeek: 5,
  sessionDurationInHours: 1,
  durationInMonths: 1,
  durationInWeeks: 4,
};

it("a page that shows other terms than the plan has now sells nothing, whoever pays and for a renewal", async () => {
  const { planId, edit } = await plan(range(1, 60));
  const buyer = await seedBuyer();
  const organizationId = await orgPaying(buyer);
  const renewsMentorshipId = await endedPlan(buyer, planId);
  // Half the sessions, at the same price.
  await edit({ durationInWeeks: 2, totalSessions: 10 });
  const start = { schedulingPeriodStartsAt: dayStart(3) };
  for (const over of [{}, { organizationId }, { renewsMentorshipId }]) {
    expect(
      await refusal(
        buy(buyer, planId, { ...start, ...over, planTermsShown: SHOWN }),
      ),
    ).toMatchObject({ httpStatus: 409, code: "PLAN_TERMS_CHANGED" });
  }
  expect(createPaymentIntent).not.toHaveBeenCalled();
  expect((await plansOf(buyer)).map((p) => p.status)).toEqual(["COMPLETED"]);

  await buy(buyer, planId, {
    ...start,
    planTermsShown: { ...SHOWN, durationInWeeks: 2 },
  });
  expect((await plansOf(buyer)).at(-1)).toMatchObject({ sessionsTotal: 10 });
}, 60_000);

describe("the buyer's own unpaid order for the plan", () => {
  it("gives way to another start, and money taken on the old order later is refunded in full", async () => {
    const { planId } = await plan(range(1, 60));
    const buyer = await seedBuyer();
    const first = await buy(buyer, planId, {
      schedulingPeriodStartsAt: dayStart(2),
    });
    const second = await buy(buyer, planId, {
      schedulingPeriodStartsAt: dayStart(5),
    });

    expect((await order(first.paymentIntent.id)).paymentStatus).toBe("EXPIRED");
    expect((await order(second.paymentIntent.id)).paymentStatus).toBe(
      "PENDING",
    );
    expect((await plansOf(buyer)).map((p) => p.status)).toEqual([
      "CANCELLED",
      "PENDING",
    ]);

    await capture(buyer, planId, first.paymentIntent.id);
    expect(await refundedPaise((await order(first.paymentIntent.id)).id)).toBe(
      Number((await order(first.paymentIntent.id)).amountPaise),
    );
    await capture(buyer, planId, second.paymentIntent.id);
    expect((await order(second.paymentIntent.id)).paymentStatus).toBe(
      "SUCCEEDED",
    );
  }, 60_000);

  it("that was paid in the meantime stands: another start is refused and nothing is released", async () => {
    const { planId } = await plan(range(1, 60));
    const buyer = await seedBuyer();
    const first = await buy(buyer, planId, {
      schedulingPeriodStartsAt: dayStart(2),
    });
    await capture(buyer, planId, first.paymentIntent.id);
    expect(
      await refusal(
        buy(buyer, planId, { schedulingPeriodStartsAt: dayStart(5) }),
      ),
    ).toMatchObject({ code: "MENTORSHIP_ALREADY_ACTIVE" });
    expect((await order(first.paymentIntent.id)).paymentStatus).toBe(
      "SUCCEEDED",
    );
    expect((await plansOf(buyer)).map((p) => p.status)).toEqual(["PENDING"]);
  }, 60_000);

  it.each(["a new plan", "a renewal"])(
    "of %s whose payment failed after its time ends with it: the plan sells again, and money that still arrives is refunded once",
    async (what) => {
      const { planId } = await plan(range(1, 60));
      const buyer = await seedBuyer();
      const start = {
        schedulingPeriodStartsAt: dayStart(3),
        ...(what === "a renewal"
          ? { renewsMentorshipId: await endedPlan(buyer, planId) }
          : {}),
      };
      const first = await buy(buyer, planId, start);
      const intent = first.paymentIntent.id;
      await prisma.payment.update({
        where: { paymentIntent: intent },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await handlePaymentFailure(intent, "declined");
      expect((await order(intent)).paymentStatus).toBe("FAILED");

      const second = await buy(buyer, planId, start);
      await capture(buyer, planId, second.paymentIntent.id);
      await capture(buyer, planId, intent);
      await capture(buyer, planId, intent);

      const failed = await order(intent);
      expect(await refundedPaise(failed.id)).toBe(Number(failed.amountPaise));
      expect(
        await prisma.refund.count({ where: { paymentId: failed.id } }),
      ).toBe(1);
      const kept = await order(second.paymentIntent.id);
      expect(kept.paymentStatus).toBe("SUCCEEDED");
      expect(await refundedPaise(kept.id)).toBe(0);
      // One plan to schedule, the one paid for.
      expect(
        (await plansOf(buyer))
          .filter((p) => p.status !== "COMPLETED")
          .map((p) => p.status),
      ).toEqual(["EXPIRED", "PENDING"]);
    },
    60_000,
  );

  it.each(["a new plan", "a renewal"])(
    "of %s gives way once the expert changed the plan, so the buyer gets what the page shows",
    async (what) => {
      const { planId, edit } = await plan(range(1, 60));
      const buyer = await seedBuyer();
      const start = {
        schedulingPeriodStartsAt: dayStart(3),
        ...(what === "a renewal"
          ? { renewsMentorshipId: await endedPlan(buyer, planId) }
          : {}),
      };
      const held = async () =>
        (await plansOf(buyer)).filter((p) => p.status !== "COMPLETED");
      let last = await buy(buyer, planId, start);
      // The same price each time: 20 sessions, then 12, then longer ones, then over six weeks.
      for (const [terms, sold] of [
        [
          { sessionsPerWeek: 3, totalSessions: 12 },
          { sessionsPerWeek: 3, sessionsTotal: 12, sessionMinutes: 60 },
        ],
        [
          { sessionDurationInHours: 0.5 },
          { sessionsPerWeek: 3, sessionsTotal: 12, sessionMinutes: 30 },
        ],
        [
          { durationInWeeks: 6, totalSessions: 18 },
          { sessionsTotal: 18, planEndsAt: new Date(dayStart(45)) },
        ],
      ] as const) {
        await edit(terms);
        const next = await buy(buyer, planId, start);
        expect(next).not.toHaveProperty("reused");
        expect((await order(last.paymentIntent.id)).paymentStatus).toBe(
          "EXPIRED",
        );
        expect((await held()).at(-1)).toMatchObject({
          ...sold,
          status: "PENDING",
        });
        last = next;
      }
      // An unchanged plan resumes its order.
      expect(await buy(buyer, planId, start)).toMatchObject({
        reused: true,
        orderId: last.paymentIntent.id,
      });

      // A plan paid for keeps what it was sold with, whatever the expert changes after.
      await capture(buyer, planId, last.paymentIntent.id);
      await edit({ sessionsPerWeek: 1, totalSessions: 6 });
      expect((await held()).at(-1)).toMatchObject({
        sessionsPerWeek: 3,
        sessionsTotal: 18,
      });
    },
    60_000,
  );

  it("gives way when an organisation pays instead", async () => {
    const { planId } = await plan(range(1, 60));
    const buyer = await seedBuyer();
    const orgId = await orgPaying(buyer);
    const start = { schedulingPeriodStartsAt: dayStart(2) };
    const own = await buy(buyer, planId, start);
    await buy(buyer, planId, { ...start, organizationId: orgId });
    expect((await order(own.paymentIntent.id)).paymentStatus).toBe("EXPIRED");
    expect((await plansOf(buyer)).map((p) => p.status)).toEqual([
      "CANCELLED",
      "PENDING",
    ]);
  }, 60_000);

  it("resumes only at a count the buyer accepts now, and keeps that count in the booking's history", async () => {
    const { planId, close } = await plan(range(1, 27).filter((d) => d % 7));
    const buyer = await seedBuyer();
    const start = { schedulingPeriodStartsAt: dayStart(1) };
    const first = await buy(buyer, planId, start);
    // Week 1 (days 1 to 7) keeps two of its six open days.
    for (const day of [1, 2, 3, 4]) await close(day);

    expect(await refusal(buy(buyer, planId, start))).toMatchObject({
      code: "ROOM_UNCONFIRMED",
      room: { fits: 17, needed: 20 },
    });
    expect((await order(first.paymentIntent.id)).paymentStatus).toBe("PENDING");

    const accepted = { ...start, acceptedUnplacedSessions: 3 };
    for (const again of [1, 2]) {
      expect(again && (await buy(buyer, planId, accepted))).toMatchObject({
        reused: true,
        orderId: first.paymentIntent.id,
      });
    }
    const [held] = await plansOf(buyer);
    const kept = await prisma.bookingStatusHistory.findMany({
      where: { entityId: held.id, reason: { not: null } },
      select: { reason: true, actorUserId: true, appointmentId: true },
    });
    expect(kept).toEqual([
      {
        reason:
          "Bought after accepting up to 3 with no time yet: 17 of the first 20 had one",
        actorUserId: buyer.userId,
        appointmentId: expect.any(String),
      },
    ]);
  }, 60_000);

  it("is not resumed from a start whose first week filled since", async () => {
    const { planId, close } = await plan([3, ...range(8, 45)]);
    const buyer = await seedBuyer();
    const start = { schedulingPeriodStartsAt: dayStart(1) };
    const first = await buy(buyer, planId, {
      ...start,
      acceptedUnplacedSessions: 4,
    });
    await close(3);
    expect(
      await refusal(
        buy(buyer, planId, { ...start, acceptedUnplacedSessions: 4 }),
      ),
    ).toMatchObject({ code: "PLAN_START_MOVED", nextStartsAt: dayStart(8) });
    // The new start then replaces the old order.
    await buy(buyer, planId, { schedulingPeriodStartsAt: dayStart(8) });
    expect((await order(first.paymentIntent.id)).paymentStatus).toBe("EXPIRED");
  }, 60_000);
});
