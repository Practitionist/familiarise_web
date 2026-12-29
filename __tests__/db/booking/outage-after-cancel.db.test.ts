/**
 * An outage found on a mentorship plan after its learner cancelled pays what the cancel left short for the ruined
 * session, once, on real Postgres: a ₹6,000 plan of four ₹1,500 sessions, two past and two never placed.
 */
import { describe, expect, it, vi } from "vitest";
import "./harness-cancel-route";
import "./harness-incident-walk";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).markupEmailMock(),
);
// The reviewed notice is not this suite's subject.
vi.mock("../../../lib/booking/outcome-notices", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/booking/outcome-notices")
  >("../../../lib/booking/outcome-notices")),
  prepareReviewedOutcomeNotices: async () => null,
}));
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { seedCase } from "../seed";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { sessionRefundCharges } from "../../../lib/backoffice/session-refund-charges";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { HOUR_MS, seedLearner } from "./harness";
import {
  hostCancels,
  learnerCancels,
  learnerPreviews,
} from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { declareOver, incidentOver } from "./harness-incident";
import { handRefundSettlingOwed } from "./harness-release-doors";
import {
  payFromWallet,
  seedHalfHeldPlan,
  SHARE,
  type SeededPlan,
} from "./harness-outage-plan";
import { payInCredit } from "./harness-plan-sessions";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;

/** What session 1 looks like when the learner cancels, before anyone calls it an outage. */
const BEFORE = {
  "cut short, already void": {
    completionStatus: "VOIDED" as const,
    outcome: "CUT_SHORT" as const,
  },
  "ended, not judged yet": {
    completionStatus: "SCHEDULED" as const,
    outcome: null,
  },
};
type Before = keyof typeof BEFORE;
const STATES = Object.keys(BEFORE) as Before[];

const becomes = (occurrenceId: string, at: Date, state: Before) =>
  prisma.appointmentOccurrence.update({
    where: { id: occurrenceId },
    data: {
      ...BEFORE[state],
      completedAt: null,
      ...(state === "ended, not judged yet"
        ? {}
        : { voidedAt: at, outcomeConfirmedAt: at, outcomeAt: at }),
    },
  });

/** The plan with session 1 in `state` and session 2 held; `terms` none sells it with no refund on a cancel. */
async function planWith(state: Before, terms: "none" | "platform" = "none") {
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  if (terms === "none") await noRefundPolicy(plan.appointmentId);
  await becomes(plan.occurrenceId, plan.hit, state);
  return plan;
}

const cancels = async (plan: SeededPlan) =>
  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );

/** Declares the outage over `at` and runs its settlement twice. */
async function outageFound(plan: SeededPlan, at: Date = plan.hit) {
  const incidentId = await declareOver(at, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);
  await settlePlatformIncidentForOne(incidentId);
  const { settledAt } = await prisma.platformIncident.findUniqueOrThrow({
    where: { id: incidentId },
    select: { settledAt: true },
  });
  expect(settledAt).not.toBeNull();
}

it.each(STATES)(
  "no-refund terms, session 1 %s at the cancel: the cancel pays ₹0 and the outage its full ₹1,500",
  async (state) => {
    const plan = await planWith(state);
    await cancels(plan);
    expect(await refundedPaise(plan.paymentId)).toBe(0);

    await outageFound(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  },
);

it.each([
  ["cut short, already void", 3 * SHARE],
  ["ended, not judged yet", 2 * SHARE],
] as const)(
  "platform terms, session 1 %s: whatever the cancel paid, the three sessions not held come to ₹4,500",
  async (state, byCancel) => {
    const plan = await planWith(state, "platform");
    await cancels(plan);
    expect(await refundedPaise(plan.paymentId)).toBe(byCancel);

    await outageFound(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
  },
);

it.each([
  ["cut short, already void", 3 * SHARE],
  ["ended, not judged yet", 2 * SHARE],
] as const)(
  "the expert cancelled, session 1 %s: with the outage the three sessions not held come to ₹4,500",
  async (state, byCancel) => {
    const plan = await planWith(state);
    expect(
      await hostCancels(plan.host, plan.appointmentId, {
        expectedRefundPaise: byCancel,
      }),
    ).toMatchObject({ status: 200 });
    expect(await refundedPaise(plan.paymentId)).toBe(byCancel);

    await outageFound(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
  },
);

it("two sessions ruined in turn, one void and one not judged at the cancel, pay ₹1,500 each", async () => {
  const plan = await planWith("cut short, already void");
  const second = new Date(plan.hit.getTime() + 7 * DAY_MS);
  await becomes(plan.occurrenceIds[1], second, "ended, not judged yet");
  await cancels(plan);

  await outageFound(plan, second);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  await outageFound(plan);

  expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);
});

it("a session held at the cancel, paid in cash by its outage, leaves the full share of one void at the cancel", async () => {
  const plan = await planWith("cut short, already void");
  await cancels(plan);

  await outageFound(plan, new Date(plan.hit.getTime() + 7 * DAY_MS));
  await outageFound(plan);

  expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);
});

it("an operator who rules the void an outage after the cancel pays the shortfall, and a later incident over it pays nothing more", async () => {
  const plan = await planWith("cut short, already void");
  await cancels(plan);
  const operator = await seedLearner();

  await overturnSessionOutcome({
    occurrenceId: plan.occurrenceId,
    outcome: "PLATFORM_OUTAGE",
    actorUserId: operator.userId,
  });

  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  await outageFound(plan);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
});

it("half-refund terms: a cut-short session refunded ₹750 by the cancel, then ruled expert absent, is owed its other ₹750 once", async () => {
  const plan = await planWith("cut short, already void");
  await noRefundPolicy(plan.appointmentId, 5_000);
  await cancels(plan);
  expect(await refundedPaise(plan.paymentId)).toBe(225_000);
  const { userId: actorUserId } = await seedLearner();
  const rule = (outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE") =>
    overturnSessionOutcome({
      occurrenceId: plan.occurrenceId,
      outcome,
      actorUserId,
    });

  // What the staff limits judge is what the ruling sends.
  const charged = async (outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE") =>
    (await sessionRefundCharges(prisma, plan.occurrenceId, outcome)).map(
      (c) => c.newPaise,
    );
  expect(await charged("HOST_ABSENT")).toEqual([75_000]);
  expect(await charged("PLATFORM_OUTAGE")).toEqual([75_000]);

  await rule("HOST_ABSENT");
  expect(await refundedPaise(plan.paymentId)).toBe(300_000);
  expect(await charged("PLATFORM_OUTAGE")).toEqual([]);

  // Ruled an outage afterwards, it has already come back in full.
  await rule("PLATFORM_OUTAGE");
  expect(await refundedPaise(plan.paymentId)).toBe(300_000);
});

it("a void the expert's own cancel had returned in full is charged nothing, and its ruling sends nothing", async () => {
  const plan = await planWith("cut short, already void");
  expect(
    await hostCancels(plan.host, plan.appointmentId, {
      expectedRefundPaise: 3 * SHARE,
    }),
  ).toMatchObject({ status: 200 });

  expect(
    await sessionRefundCharges(prisma, plan.occurrenceId, "HOST_ABSENT"),
  ).toEqual([]);
  await overturnSessionOutcome({
    occurrenceId: plan.occurrenceId,
    outcome: "HOST_ABSENT",
    actorUserId: (await seedLearner()).userId,
  });
  expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
});

it("a ₹500 goodwill refund before the cancel counts towards the ruined session's ₹1,500, as it does when the outage is known first", async () => {
  const known = await planWith("cut short, already void");
  const later = await planWith("cut short, already void");
  for (const plan of [known, later]) await supportRefund(plan, 50_000, null);

  await declareOver(known.hit, known.host.userId);
  await cancels(known);
  await cancels(later);
  await outageFound(later);

  expect(await refundedPaise(known.paymentId)).toBe(SHARE);
  expect(await refundedPaise(later.paymentId)).toBe(SHARE);
});

it.each(["the cancel", "the outage"])(
  "a cancel and an outage at the same moment, %s asked first, pay ₹1,500 between them",
  async (first) => {
    for (const state of STATES) {
      const plan = await planWith(state);
      const { id: incidentId } = await incidentOver(plan.hit, plan.host.userId);
      const steps: (() => Promise<unknown>)[] = [
        () => learnerCancels(plan.learner, plan.appointmentId),
        () => settlePlatformIncidentForOne(incidentId),
      ];
      if (first === "the outage") steps.reverse();
      await Promise.all(steps.map((step) => step()));
      // A cancel whose shown figure moved under it was refused, and a busy walk left the session: both ask again.
      await learnerCancels(plan.learner, plan.appointmentId);
      await settlePlatformIncidentForOne(incidentId);

      expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
    }
  },
);

it("an operator's ruling and an incident at the same moment pay ₹1,500 once", async () => {
  const plan = await planWith("cut short, already void");
  await cancels(plan);
  const operator = await seedLearner();
  const { id: incidentId } = await incidentOver(plan.hit, plan.host.userId);
  await Promise.allSettled([
    overturnSessionOutcome({
      occurrenceId: plan.occurrenceId,
      outcome: "PLATFORM_OUTAGE",
      actorUserId: operator.userId,
    }),
    settlePlatformIncidentForOne(incidentId),
  ]);
  await settlePlatformIncidentForOne(incidentId);

  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
});

it("an organisation's plan gets the shortfall back in its wallet", async () => {
  const plan = await planWith("ended, not judged yet");
  const billingAccountId = await payFromWallet(plan);
  const writer = await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
  await cancels(plan);

  await outageFound(plan);

  const { walletBalancePaise } = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { walletBalancePaise: true },
  });
  expect(Number(walletBalancePaise)).toBe(SHARE);
});

it("a plan paid in referral credit queues the ruined session's credit for an operator", async () => {
  const plan = await planWith("cut short, already void");
  await payInCredit(plan);
  await cancels(plan);

  await outageFound(plan);

  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `partial-credit:${plan.paymentId}` },
    }),
  ).toBe(1);
  expect(await refundedPaise(plan.paymentId)).toBe(0);
});

/**
 * What support's removal of one ₹1,500 session comes to with the outage's share: the same session when its case
 * names the ruined one, another session otherwise. Undelivered: three sessions, ₹4,500.
 */
describe("support took one session off the plan and refunded its ₹1,500", () => {
  type Names = "the ruined session" | "another session" | "no session";
  const removal = (plan: SeededPlan, names: Names) =>
    supportRefund(plan, SHARE, {
      sessions: 1,
      occurrenceId: {
        "the ruined session": plan.occurrenceIds[0],
        "another session": plan.occurrenceIds[1],
        "no session": null,
      }[names],
    });
  const CASES: [Names, number][] = [
    ["the ruined session", SHARE],
    ["another session", 2 * SHARE],
    ["no session", 2 * SHARE],
  ];

  it.each(CASES)(
    "its case names %s, the outage known before the cancel: %i in all, as the preview showed",
    async (names, total) => {
      const plan = await planWith("cut short, already void");
      await declareOver(plan.hit, plan.host.userId);
      await removal(plan, names);

      expect(
        await learnerPreviews(plan.learner, plan.appointmentId),
      ).toMatchObject({ estimatedRefundPaise: total - SHARE });
      await cancels(plan);

      expect(await refundedPaise(plan.paymentId)).toBe(total);
    },
  );

  it.each(CASES)(
    "its case names %s, the outage found after the cancel: %i in all",
    async (names, total) => {
      const plan = await planWith("cut short, already void");
      await removal(plan, names);
      await cancels(plan);
      expect(await refundedPaise(plan.paymentId)).toBe(SHARE);

      await outageFound(plan);

      expect(await refundedPaise(plan.paymentId)).toBe(total);
    },
  );

  it.each(CASES)(
    "its case names %s, the outage found after the plan's end: %i in all until the end pays the rest",
    async (names, total) => {
      const plan = await planWith("cut short, already void");
      await removal(plan, names);
      await prisma.mentorship.update({
        where: { id: plan.mentorshipId },
        data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
      });

      await outageFound(plan);
      expect(await refundedPaise(plan.paymentId)).toBe(total);
      await settleCancelledSessions();

      expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
    },
  );

  it("all three sessions taken off and refunded: the outage adds nothing to the ₹4,500 not delivered", async () => {
    const plan = await planWith("cut short, already void");
    await supportRefund(plan, 3 * SHARE, { sessions: 3, occurrenceId: null });

    // Nothing is left to cancel, so the outage is found on the plan as it stands.
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
    });
    await outageFound(plan);
    await settleCancelledSessions();

    expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
  });
});

/**
 * Money given back by hand once the plan has closed is an advance on what the plan still owes, whoever sent it: a
 * session found ruined later pays only what is left of its ₹1,500.
 */
describe("money refunded by hand after the plan closed", () => {
  const byHand = (
    plan: SeededPlan,
    paise: number,
    over: { status?: "SUCCEEDED" | "FAILED"; metadata?: object } = {},
  ) =>
    prisma.refund.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(paise),
        status: over.status ?? "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: `ops:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        ...(over.metadata ? { metadata: over.metadata } : {}),
      },
    });
  const support = (plan: SeededPlan, occurrenceId: string | null) =>
    supportRefund(plan, SHARE, { sessions: null, occurrenceId });

  it.each<[string, (plan: SeededPlan) => Promise<unknown>]>([
    [
      "support, on a case that names the session",
      (plan) => support(plan, plan.occurrenceId),
    ],
    ["support, on a case that names none", (plan) => support(plan, null)],
    ["an operator", (plan) => byHand(plan, SHARE)],
  ])(
    "₹1,500 from %s after the cancel: the outage found later adds nothing",
    async (_who, refund) => {
      for (const state of STATES) {
        const plan = await planWith(state);
        await cancels(plan);
        await refund(plan);

        await outageFound(plan);

        expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
      }
    },
  );

  it("₹500 after the cancel comes off the first of two ruined sessions and not off the second", async () => {
    const plan = await planWith("cut short, already void");
    const second = new Date(plan.hit.getTime() + 7 * DAY_MS);
    await becomes(plan.occurrenceIds[1], second, "ended, not judged yet");
    await cancels(plan);
    await byHand(plan, 50_000);

    await outageFound(plan);
    expect(await refundedPaise(plan.paymentId)).toBe(50_000 + 100_000);
    await outageFound(plan, second);

    expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);
  });

  it("₹500 given between two outages comes off the second", async () => {
    const plan = await planWith("cut short, already void");
    const second = new Date(plan.hit.getTime() + 7 * DAY_MS);
    await becomes(plan.occurrenceIds[1], second, "ended, not judged yet");
    await cancels(plan);

    await outageFound(plan);
    await byHand(plan, 50_000);
    await outageFound(plan, second);

    expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);
  });

  it("a hand refund recorded as settling the session's own refund pays for it once, however often it is ruled an outage again", async () => {
    const plan = await planWith("cut short, already void");
    await cancels(plan);
    await declareOver(plan.hit, plan.host.userId);
    await handRefundSettlingOwed(plan.paymentId, SHARE);
    const operator = await seedLearner();

    for (const outcome of ["CUT_SHORT", "PLATFORM_OUTAGE"] as const) {
      await overturnSessionOutcome({
        occurrenceId: plan.occurrenceId,
        outcome,
        actorUserId: operator.userId,
      });
    }

    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  });

  it("a refund that failed returned nothing, so the outage pays the whole ₹1,500", async () => {
    const plan = await planWith("cut short, already void");
    await cancels(plan);
    await byHand(plan, SHARE, { status: "FAILED" });

    await outageFound(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  });

  it("a hand refund that settled what the cancel owed is the cancel's own ₹3,000, not an advance", async () => {
    const plan = await planWith("ended, not judged yet", "platform");
    await cancels(plan);
    const sent = await prisma.refund.findFirstOrThrow({
      where: { paymentId: plan.paymentId },
      select: { id: true, dedupeKey: true },
    });
    await prisma.refund.update({
      where: { id: sent.id },
      data: {
        dedupeKey: `ops:${randomUUID()}`,
        metadata: {
          settledOwed: {
            key: sent.dedupeKey,
            reason: "cancelled",
            owedPaise: 2 * SHARE,
            settledPaise: 2 * SHARE,
            stillOwedPaise: 0,
            note: "settled by hand",
          },
        },
      },
    });

    await outageFound(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
  });

  it.each(["the learner's cancel", "the plan's end"])(
    "₹1,500 for a held session after %s: the outage found over that session adds nothing",
    async (close) => {
      const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
      await noRefundPolicy(plan.appointmentId);
      if (close === "the plan's end") {
        await prisma.mentorship.update({
          where: { id: plan.mentorshipId },
          data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
        });
        await settleCancelledSessions();
      } else {
        await cancels(plan);
      }
      const byClose = await refundedPaise(plan.paymentId);
      await byHand(plan, SHARE);

      await outageFound(plan, new Date(plan.hit.getTime() + 7 * DAY_MS));

      expect(await refundedPaise(plan.paymentId)).toBe(byClose + SHARE);
    },
  );
});

it("a held session found ruined after the plan's end is owed in full on top of the share that end returned", async () => {
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
  });
  await settleCancelledSessions();
  expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);

  await outageFound(plan, new Date(plan.hit.getTime() + 7 * DAY_MS));

  expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
});

/** An approved support refund of `paise`, taking `sessions` off the plan when given, on a case about `occurrenceId`. */
async function supportRefund(
  plan: SeededPlan,
  paise: number,
  removed: { sessions: number | null; occurrenceId: string | null } | null,
) {
  const refund = await prisma.refund.create({
    data: {
      paymentId: plan.paymentId,
      amountPaise: BigInt(paise),
      status: "SUCCEEDED",
      refundId: `rfnd_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
    },
  });
  const supportCase = await seedCase(plan.learner.userId);
  await prisma.supportCase.update({
    where: { id: supportCase.id },
    data: {
      appointmentId: plan.appointmentId,
      appointmentOccurrenceId: removed?.occurrenceId ?? null,
    },
  });
  await prisma.supportFinancialRecommendation.create({
    data: {
      caseId: supportCase.id,
      paymentId: plan.paymentId,
      proposedById: plan.host.userId,
      clientActionId: randomUUID(),
      amountPaise: BigInt(paise),
      reason: "support refund",
      sessionsRemoved: removed?.sessions ?? null,
      isApproved: true,
      decidedAt: new Date(),
      decidedById: plan.host.userId,
      refundId: refund.id,
    },
  });
  if (removed?.sessions) {
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { sessionsRefunded: { increment: removed.sessions } },
    });
  }
}
