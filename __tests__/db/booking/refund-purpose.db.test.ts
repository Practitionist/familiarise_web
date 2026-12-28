/**
 * A person who refunds money on a mentorship plan says whether it is part of what the learner is owed or goodwill on
 * top, on real Postgres through each back-office door. The first comes off what the plan pays back later, the second
 * never does, and all refunds together stop at what was paid. A ₹6,000 plan of four ₹1,500 sessions, two past.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import "./harness-guard-mocks";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Client } from "pg";
import prisma from "../../../lib/prisma";
import { caseVersion, rowId, seedCase, seedUser } from "../seed";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { performCaseAction } from "../../../lib/support/case-actions";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { POST as issueDoor } from "../../../app/api/admin/refunds/issue/route";
import { POST as adminDoor } from "../../../app/api/admin/refunds/route";
import { HOUR_MS, seedHost } from "./harness";
import {
  hostCancels,
  learnerCancels,
  seatClassBuyer,
  seedClassUnderWay,
} from "./harness-class-series";
import { shownCancelBody } from "./harness-cancel-quote";
import { opsAdmin, refundDoor } from "./harness-edges";
import { gateHolder } from "./harness-gates";
import { declareOver } from "./harness-incident";
import {
  payFromWallet,
  seedHalfHeldPlan,
  SHARE,
  type SeededPlan,
} from "./harness-outage-plan";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise } from "./harness-refunds";
import { sessionUser } from "./harness-session";

const DAY_MS = 24 * HOUR_MS;
const GIFT = 50_000;
type Purpose = "PART_OF_OWED" | "GOODWILL";

let admin: { userId: string; role: "ADMIN" };
beforeAll(async () => {
  admin = (await seedUser("ADMIN")) as typeof admin;
});
/** Every refund runs through the real writer; the plans here are paid from an organisation's wallet, so nothing leaves the machine. */
beforeEach(async () => {
  const writer = await vi.importActual<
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

/** Staff recommend a support refund on the plan; the answer is the admin's approval, which sends it. */
async function supportRecommends(
  plan: SeededPlan,
  paise: number,
  what: {
    purpose?: Purpose;
    sessions?: number;
    coveredOccurrenceIds?: string[];
    /** The session the case is about. */
    about?: string;
  },
) {
  const { about, ...input } = what;
  const supportCase = await seedCase(plan.learner.userId, {
    category: "PAYMENT_ISSUE",
    ...(about
      ? { appointmentId: plan.appointmentId, appointmentOccurrenceId: about }
      : {}),
    subjects: [
      {
        subjectType: "PAYMENT",
        subjectId: plan.paymentId,
        isPrimary: !about,
      },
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
      ...input,
    },
  );
  const review = {
    action: "REVIEW_REFUND" as const,
    clientActionId: randomUUID(),
    expectedUpdatedAt: await caseVersion(supportCase.id),
    recommendationId: rowId(recommendation),
    approve: true,
    reason: "Checked the session log",
    confirm: "REFUND",
    expectedRefundablePaise: 600_000 - (await refundedPaise(plan.paymentId)),
  };
  return () => performCaseAction(supportCase.id, admin, review);
}

const supportRefunds = async (
  ...args: Parameters<typeof supportRecommends>
): Promise<unknown> => (await supportRecommends(...args))();

const errorCode = (body: unknown) => (body as { code?: string }).code;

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
    const moved = errorCode(first.body) === "REFUND_QUOTE_CHANGED";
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

/** Every close, the expert's cancel included: it returns what was not held in full, on any terms. */
const CLOSES: typeof LATER = {
  ...LATER,
  "the expert's cancel": async (plan) => {
    const cancel = async () => {
      sessionUser.current = {
        id: plan.host.userId,
        role: "EXPERT",
        expertProfileId: plan.host.expertProfileId,
        learnerProfileId: null,
        name: "Host",
      };
      return hostCancels(
        plan.host,
        plan.appointmentId,
        await shownCancelBody(plan.appointmentId),
      );
    };
    const first = await cancel();
    const moved = errorCode(first.body) === "REFUND_QUOTE_CHANGED";
    expect((moved ? await cancel() : first).status).toBe(200);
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

it.each([
  ["everything paid", 600_000, "CANCELLED", "REFUNDED"],
  ["all but a rupee", 599_900, "APPROVED", "CONFIRMED"],
])(
  "a support case giving back %s, the place not ticked, leaves the plan as the money says",
  async (_case, paise, plan, place) => {
    const { mentorshipId, paymentId, ...rest } = await planPaidByWallet();
    await supportRefunds({ mentorshipId, paymentId, ...rest }, paise, {
      purpose: "GOODWILL",
    });

    expect(await refundedPaise(paymentId)).toBe(paise);
    expect(
      await prisma.mentorship.findUniqueOrThrow({
        where: { id: mentorshipId },
        select: { status: true },
      }),
    ).toEqual({ status: plan });
    expect(
      await prisma.appointmentParticipant.findFirstOrThrow({
        where: { paymentId },
        select: { status: true },
      }),
    ).toEqual({ status: place });
  },
);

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

/** The outcome ops give the ruined session, as the session door does. */
const rules = (plan: SeededPlan, outcome: "HELD" | "PLATFORM_OUTAGE") =>
  overturnSessionOutcome({
    occurrenceId: plan.occurrenceId,
    outcome,
    actorUserId: admin.userId,
  });

const sessionOf = (plan: SeededPlan) =>
  prisma.appointmentOccurrence.findUniqueOrThrow({
    where: { id: plan.occurrenceId },
    select: { completionStatus: true },
  });

it.each(["ticked on the refund", "the case is about"])(
  "a lost session %s stays lost once support refunded it: it cannot be given back as held",
  async (named) => {
    const plan = await planPaidByWallet();
    await declareOver(plan.hit, plan.host.userId);
    await supportRefunds(plan, SHARE, {
      sessions: 1,
      ...(named === "ticked on the refund"
        ? { coveredOccurrenceIds: [plan.occurrenceId] }
        : { about: plan.occurrenceId }),
    });

    await expect(rules(plan, "HELD")).rejects.toMatchObject({
      code: "OUTCOME_SETTLED",
    });

    expect(await sessionOf(plan)).toEqual({ completionStatus: "VOIDED" });
    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  },
);

/** A lost session and support's recommendation that names it, ready to approve. */
async function namedRecommendation() {
  const plan = await planPaidByWallet();
  await declareOver(plan.hit, plan.host.userId);
  const approve = await supportRecommends(plan, SHARE, {
    sessions: 1,
    coveredOccurrenceIds: [plan.occurrenceId],
  });
  return { plan, approve };
}

it("a ticked session given back as held before the approval is not refunded", async () => {
  const { plan, approve } = await namedRecommendation();
  await rules(plan, "HELD");

  await expect(approve()).rejects.toMatchObject({ code: "INVALID_SESSIONS" });

  expect(await refundedPaise(plan.paymentId)).toBe(0);
});

it("a ticked session is either refunded or given back as held when both happen at the same moment", async () => {
  for (let round = 0; round < 4; round += 1) {
    const { plan, approve } = await namedRecommendation();

    await Promise.allSettled([approve(), rules(plan, "HELD")]);

    const lost = (await sessionOf(plan)).completionStatus === "VOIDED";
    expect(await refundedPaise(plan.paymentId)).toBe(lost ? SHARE : 0);
  }
});

it("a session support already refunded cannot be named on a second refund", async () => {
  const plan = await planPaidByWallet();
  await declareOver(plan.hit, plan.host.userId);
  const named = { sessions: 1, coveredOccurrenceIds: [plan.occurrenceId] };
  await supportRefunds(plan, SHARE, named);

  await expect(supportRefunds(plan, SHARE, named)).rejects.toMatchObject({
    code: "INVALID_SESSIONS",
  });
});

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

/** What the payment gave back and still owes, once everything under way has finished. */
async function returnedOrOwed(paymentId: string) {
  const { refundOwedPaise } = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { refundOwedPaise: true },
  });
  return (await refundedPaise(paymentId)) + Number(refundOwedPaise ?? 0);
}

const RACES = Object.keys(DOORS).flatMap((door) =>
  Object.keys(CLOSES).flatMap((close) => [
    [door, close, "PART_OF_OWED", 2 * SHARE] as const,
    [door, close, "GOODWILL", 2 * SHARE + GIFT] as const,
  ]),
);

/** The door's refund, ready to send; an advance the close left nothing to pay towards may be refused, goodwill may not. */
async function ready(plan: SeededPlan, door: string, purpose: Purpose) {
  const send =
    door === "a support case"
      ? await supportRecommends(plan, GIFT, { purpose })
      : () => DOORS[door](plan, GIFT, purpose);
  return (): Promise<unknown> =>
    purpose === "GOODWILL" ? send() : send().catch(() => undefined);
}

it.each(RACES)(
  "₹500 through %s is being written when %s starts: %s ends at %i in all",
  async (door, close, purpose, total) => {
    const plan = await planPaidByWallet();
    const send = await ready(plan, door, purpose);
    const holder = await gateHolder();
    try {
      await holder.hold("refund", plan.paymentId);
      const refund = send();
      const writing = await holder.waiterAtGate();
      const closing = CLOSES[close](plan);
      await Promise.race([closing, holder.waiterBehind(writing)]);
      await holder.letGo("refund");
      await Promise.all([refund, closing]);
    } finally {
      await holder.end();
    }

    expect(await returnedOrOwed(plan.paymentId)).toBe(total);
  },
);

it.each(RACES)(
  "₹500 through %s starts while %s is being written: %s ends at %i in all",
  async (door, close, purpose, total) => {
    const plan = await planPaidByWallet();
    const send = await ready(plan, door, purpose);
    const holder = await gateHolder();
    const stop = new Client({ connectionString: process.env.DATABASE_URL });
    await stop.connect();
    try {
      // The close has read the refunds and waits to write the plan's row.
      await stop.query("BEGIN");
      const { rows } = await stop.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid FROM "Mentorship" WHERE id = $1 FOR UPDATE',
        [plan.mentorshipId],
      );
      const closing = CLOSES[close](plan);
      const writing = (await holder.waiterBehind(rows[0].pid)).pid;
      const refund = send();
      await Promise.race([refund, holder.waiterBehind(writing)]);
      await stop.query("COMMIT");
      await Promise.all([refund, closing]);
    } finally {
      await stop.end();
      await holder.end();
    }

    expect(await returnedOrOwed(plan.paymentId)).toBe(total);
  },
);

it.each([
  ["PART_OF_OWED", SHARE],
  ["GOODWILL", SHARE + GIFT],
] as const)(
  "₹500 is being written when an outage found after a no-refund cancel is priced: %s ends at %i in all",
  async (purpose, total) => {
    const plan = await planPaidByWallet("none");
    await LATER["the learner's cancel"](plan);
    const send = await ready(plan, "Issue refund", purpose);
    const holder = await gateHolder();
    try {
      await holder.hold("refund", plan.paymentId);
      const refund = send();
      const writing = await holder.waiterAtGate();
      const pricing = declareOver(plan.hit, plan.host.userId);
      await Promise.race([pricing, holder.waiterBehind(writing)]);
      await holder.letGo("refund");
      await Promise.all([refund, pricing]);
    } finally {
      await holder.end();
    }

    expect(await returnedOrOwed(plan.paymentId)).toBe(total);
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
