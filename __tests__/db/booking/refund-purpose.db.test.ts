/**
 * A person who refunds money on a mentorship plan says whether it is part of what the learner is owed or goodwill on
 * top, on real Postgres through each back-office door. The first comes off what the plan pays back later, the second
 * never does, and all refunds together stop at what was paid. A ₹6,000 plan of four ₹1,500 sessions, two past.
 */
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { performCaseAction } from "../../../lib/support/case-actions";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { POST as issueDoor } from "../../../app/api/admin/refunds/issue/route";
import { POST as adminDoor } from "../../../app/api/admin/refunds/route";
import { HOUR_MS, seedHost } from "./harness";
import {
  learnerCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { opsAdmin, refundDoor } from "./harness-edges";
import { declareOver } from "./harness-incident";
import {
  payFromWallet,
  seedHalfHeldPlan,
  SHARE,
  type SeededPlan,
} from "./harness-outage-plan";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise } from "./harness-refunds";

const DAY_MS = 24 * HOUR_MS;
const GIFT = 50_000;
type Purpose = "PART_OF_OWED" | "GOODWILL";

let admin: { userId: string; role: "ADMIN" };
beforeAll(async () => {
  admin = (await seedUser("ADMIN")) as typeof admin;
});
/** Every refund runs through the real writer; the plans here are paid from an organisation's wallet, so nothing leaves the machine. */
beforeEach(() => {
  const writer = jest.requireActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockReset();
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
});

async function planPaidByWallet(terms: "none" | "platform" = "platform") {
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  await payFromWallet(plan);
  if (terms === "none") await noRefundPolicy(plan.appointmentId);
  return plan;
}

/** A POST to a back-office refund door as the admin. */
async function post(
  door: typeof issueDoor,
  body: Record<string, unknown>,
): Promise<{ status: number; body: { code?: string } }> {
  opsAdmin.id = admin.userId;
  const res = await door(
    new NextRequest("https://x.test/api/admin/refunds", {
      method: "POST",
      headers: { "Idempotency-Key": `key-${randomUUID()}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        reason: "sorry for the delay",
        confirm: "REFUND",
        ...body,
      }),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: res.status, body: (await res.json()) as { code?: string } };
}

/** A support refund on the plan, recommended by staff and approved by the admin. */
async function supportRefunds(
  plan: SeededPlan,
  paise: number,
  what: {
    purpose?: Purpose;
    sessions?: number;
    coveredOccurrenceIds?: string[];
  },
) {
  const supportCase = await seedCase(plan.learner.userId, {
    category: "PAYMENT_ISSUE",
    subjects: [
      { subjectType: "PAYMENT", subjectId: plan.paymentId, isPrimary: true },
    ],
  });
  const recommendation = await performCaseAction(
    supportCase.id,
    await seedUser("STAFF"),
    {
      action: "RECOMMEND_REFUND",
      clientActionId: randomUUID(),
      expectedUpdatedAt: await caseVersion(supportCase.id),
      paymentId: plan.paymentId,
      amountPaise: paise,
      reason: "sorry for the delay",
      releasesSeat: false,
      ...what,
    },
  );
  await performCaseAction(supportCase.id, admin, {
    action: "REVIEW_REFUND",
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(supportCase.id),
    recommendationId: rowId(recommendation),
    approve: true,
    reason: "Checked the session log",
    expectedRefundablePaise: 600_000 - (await refundedPaise(plan.paymentId)),
  });
}

const DOORS: Record<
  string,
  (plan: SeededPlan, paise: number, purpose?: Purpose) => Promise<unknown>
> = {
  "Issue refund": async (plan, amountPaise, purpose) =>
    expect(
      await post(issueDoor, {
        paymentId: plan.paymentId,
        amountPaise,
        purpose,
      }),
    ).toMatchObject({ status: 200 }),
  "the admin refund route": async (plan, amountPaise, purpose) =>
    expect(
      await post(adminDoor, {
        paymentId: plan.paymentId,
        amountPaise,
        purpose,
      }),
    ).toMatchObject({ status: 200 }),
  "a support case": (plan, paise, purpose) =>
    supportRefunds(plan, paise, { purpose }),
};

const LATER: Record<string, (plan: SeededPlan) => Promise<unknown>> = {
  "the learner's cancel": async (plan) => {
    const cancel = () => learnerCancels(plan.learner, plan.appointmentId);
    const first = await cancel();
    // A figure that moved since the dialog showed it is refused, and the learner confirms the new one.
    const moved =
      first.status === 409 &&
      (await first.json()).code === "REFUND_QUOTE_CHANGED";
    expect((moved ? await cancel() : first).status).toBe(200);
  },
  "the plan's end": async (plan) => {
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
    });
    await settleCancelledSessions();
  },
};

const CASES = Object.keys(DOORS).flatMap((door) =>
  Object.keys(LATER).flatMap((later) => [
    [door, later, "PART_OF_OWED" as const, 2 * SHARE] as const,
    [door, later, "GOODWILL" as const, 2 * SHARE + GIFT] as const,
  ]),
);

it.each(CASES)(
  "₹500 through %s, then %s of the ₹3,000 not held: %s comes to %i in all",
  async (door, later, purpose, total) => {
    const plan = await planPaidByWallet();
    await DOORS[door](plan, GIFT, purpose);

    await LATER[later](plan);

    expect(await refundedPaise(plan.paymentId)).toBe(total);
  },
);

it.each(["PART_OF_OWED", "GOODWILL"] as const)(
  "an outage found after a no-refund cancel nets ₹500 given before or after it only when it was part of what is owed: %s",
  async (purpose) => {
    for (const when of ["before", "after"]) {
      const plan = await planPaidByWallet("none");
      if (when === "before") await DOORS["Issue refund"](plan, GIFT, purpose);
      await LATER["the learner's cancel"](plan);
      if (when === "after") await DOORS["a support case"](plan, GIFT, purpose);

      const incidentId = await declareOver(plan.hit, plan.host.userId);
      await settlePlatformIncidentForOne(incidentId);

      expect(await refundedPaise(plan.paymentId)).toBe(
        purpose === "GOODWILL" ? SHARE + GIFT : SHARE,
      );
    }
  },
);

it("goodwill never takes the refunds past what was paid: ₹4,000 of it leaves ₹2,000 for a cancel that owes ₹3,000", async () => {
  const plan = await planPaidByWallet();
  await DOORS["Issue refund"](plan, 400_000, "GOODWILL");

  await LATER["the learner's cancel"](plan);

  expect(await refundedPaise(plan.paymentId)).toBe(600_000);
});

it("goodwill settles no refund the payment already owes, and an advance does", async () => {
  for (const [purpose, stillOwed] of [
    ["GOODWILL", 2 * SHARE],
    ["PART_OF_OWED", 2 * SHARE - GIFT],
  ] as const) {
    const plan = await planPaidByWallet();
    refundDoor.refundBookingPayment.mockRejectedValueOnce(new Error("down"));
    await LATER["the learner's cancel"](plan);

    await DOORS["Issue refund"](plan, GIFT, purpose);

    const { refundOwedPaise } = await prisma.payment.findUniqueOrThrow({
      where: { id: plan.paymentId },
      select: { refundOwedPaise: true },
    });
    expect(Number(refundOwedPaise)).toBe(stillOwed);
  }
});

it("a refund from before the choice existed counts as part of what is owed, at a cancel as at the plan's end", async () => {
  for (const later of Object.values(LATER)) {
    const plan = await planPaidByWallet();
    await prisma.refund.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(GIFT),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        dedupeKey: `ops:${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    await later(plan);

    expect(await refundedPaise(plan.paymentId)).toBe(2 * SHARE);
  }
});

it("each door refuses an amount on a plan with no choice, sends nothing, and records the one it was given", async () => {
  const plan = await planPaidByWallet();
  for (const door of [issueDoor, adminDoor]) {
    expect(
      await post(door, { paymentId: plan.paymentId, amountPaise: GIFT }),
    ).toMatchObject({ status: 400, body: { code: "REFUND_PURPOSE_REQUIRED" } });
  }
  await expect(supportRefunds(plan, GIFT, {})).rejects.toMatchObject({
    code: "REFUND_PURPOSE_REQUIRED",
  });
  expect(await refundedPaise(plan.paymentId)).toBe(0);

  await DOORS["Issue refund"](plan, GIFT, "GOODWILL");

  expect(
    await prisma.refund.findFirstOrThrow({
      where: { paymentId: plan.paymentId },
      select: { purpose: true },
    }),
  ).toEqual({ purpose: "GOODWILL" });
  const audit = await prisma.opsActionLog.findFirstOrThrow({
    where: { targetId: plan.paymentId, action: "refund.issue" },
    select: { after: true },
  });
  expect(audit.after).toMatchObject({ purpose: "GOODWILL" });
});

it("a full refund of a plan and an amount on a class seat need no choice, and a class seat refuses one", async () => {
  const plan = await planPaidByWallet();
  expect(await post(issueDoor, { paymentId: plan.paymentId })).toMatchObject({
    status: 200,
  });

  const shape = { price: 800_000, sessions: 8, delivered: 2 };
  const cls = await seedClassUnderWay(await seedHost(), shape);
  const seat = await seatClassBuyer(cls, shape);
  expect(
    await post(issueDoor, {
      paymentId: seat.paymentId,
      amountPaise: GIFT,
      purpose: "GOODWILL",
    }),
  ).toMatchObject({ status: 400, body: { code: "INVALID_BODY" } });
});

it.each([
  ["naming the ruined session", true, SHARE],
  ["naming none", false, 2 * SHARE],
])(
  "support takes one session off the plan %s, whatever its case is about: the cancel then brings it to the right total",
  async (_case, names, total) => {
    const plan = await planPaidByWallet("none");
    await declareOver(plan.hit, plan.host.userId);
    await supportRefunds(plan, SHARE, {
      sessions: 1,
      ...(names ? { coveredOccurrenceIds: [plan.occurrenceId] } : {}),
    });

    const cancelled = await learnerCancels(plan.learner, plan.appointmentId);

    expect(cancelled.status).toBe(200);
    expect(await refundedPaise(plan.paymentId)).toBe(total);
  },
);

it("support cannot name a session that was not lost, or more sessions than it refunds", async () => {
  const plan = await planPaidByWallet();
  await declareOver(plan.hit, plan.host.userId);
  for (const coveredOccurrenceIds of [
    [plan.occurrenceIds[1]],
    [plan.occurrenceId, plan.occurrenceId],
  ]) {
    await expect(
      supportRefunds(plan, SHARE, { sessions: 1, coveredOccurrenceIds }),
    ).rejects.toMatchObject({ code: "INVALID_SESSIONS" });
  }
});

it.each(
  Object.keys(LATER).flatMap((later) => [
    [later, "PART_OF_OWED", 2 * SHARE] as const,
    [later, "GOODWILL", 2 * SHARE + GIFT] as const,
  ]),
)(
  "₹500 sent at the same moment as %s ends as one after the other would: %s, %i in all",
  async (later, purpose, total) => {
    for (let round = 0; round < 4; round += 1) {
      const plan = await planPaidByWallet();

      const [gift] = await Promise.all([
        post(issueDoor, {
          paymentId: plan.paymentId,
          amountPaise: GIFT,
          purpose,
        }),
        LATER[later](plan),
      ]);

      const { refundOwedPaise } = await prisma.payment.findUniqueOrThrow({
        where: { id: plan.paymentId },
        select: { refundOwedPaise: true },
      });
      // A hand refund that meets the owed refund in flight is refused, and sends nothing.
      const refused = gift.status === 200 ? 0 : GIFT;
      expect(
        (await refundedPaise(plan.paymentId)) + Number(refundOwedPaise ?? 0),
      ).toBe(purpose === "GOODWILL" ? total - refused : total);
    }
  },
);

it("one dialog sent twice, once for each purpose, refunds once under the purpose stored", async () => {
  const plan = await planPaidByWallet();
  const idempotencyKey = randomUUID();

  const answers = await Promise.all(
    (["PART_OF_OWED", "GOODWILL"] as const).map((purpose) =>
      post(issueDoor, {
        paymentId: plan.paymentId,
        amountPaise: GIFT,
        purpose,
        idempotencyKey,
      }),
    ),
  );

  expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
  expect(await refundedPaise(plan.paymentId)).toBe(GIFT);
});
