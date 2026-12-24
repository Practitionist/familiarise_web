/** A plan session the platform ruined comes back at its full share when the plan closes before making it up, whatever its terms, on real Postgres. */
import { expect, it, vi } from "vitest";
import "./harness-cancel-route.vt";
import "./harness-incident-walk.vt";
vi.mock("../../../lib/email/render", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).markupEmailMock(),
);
import prisma from "../../../lib/prisma";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
} from "../../../lib/payments/operations/refund-owed";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { banLearner } from "./harness-ban";
import { HOUR_MS, seedConsultee } from "./harness";
import { learnerCancels, learnerPreviews } from "./harness-class-series.vt";
import { refundDoor } from "./harness-edges.vt";
import { declareOver } from "./harness-incident";
import {
  payFromWallet,
  seedHalfHeldPlan,
  SHARE,
  type SeededPlan,
} from "./harness-outage-plan";
import { payInCredit } from "./harness-plan-sessions";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds.vt";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
const OUTAGE_LINE =
  "It includes 1 session lost to a problem on our side, returned in full.";

/** A plan sold with no refund on any cancel, whose first held session an incident voided and put back into the plan. */
async function ruinedPlan() {
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  await noRefundPolicy(plan.appointmentId);
  const incidentId = await declareOver(plan.hit, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);
  return plan;
}

/** The refund door as production runs it; only the organisation and credit rails, which never leave the machine. */
async function realRefundDoor() {
  const writer = await vi.importActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );
}

const addSession = (
  plan: SeededPlan,
  ordinal: number,
  startsAt: Date,
  completionStatus: "SCHEDULED" | "COMPLETED",
) =>
  prisma.appointmentOccurrence.create({
    data: {
      appointmentId: plan.appointmentId,
      ordinal,
      startsAt,
      endsAt: new Date(startsAt.getTime() + HOUR_MS),
      isTentative: false,
      expertProfileId: plan.host.expertProfileId,
      completionStatus,
    },
  });

it("a learner's cancel of a no-refund plan pays the ruined session alone, as the preview showed it, and its reason and email name it", async () => {
  const plan = await ruinedPlan();

  const shown = await learnerPreviews(plan.learner, plan.appointmentId);
  expect(shown).toMatchObject({
    estimatedRefundPaise: SHARE,
    outageSessions: 1,
    outageRefundPaise: SHARE,
  });
  const cancelled = await learnerCancels(plan.learner, plan.appointmentId, {
    expectedRefundPaise: SHARE,
  });

  expect(cancelled).toMatchObject({
    status: 200,
    body: { refund: { status: "REFUNDED", amountRefundedPaise: SHARE } },
  });
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  expect(refundDoor.refundBookingPayment).toHaveBeenCalledWith(
    expect.objectContaining({
      paymentId: plan.paymentId,
      reason: expect.stringContaining(
        "₹1500.00 with 1 lost to a platform problem in full",
      ),
    }),
  );
  const email = await prisma.emailOutbox.findFirstOrThrow({
    where: {
      emailType: "APPOINTMENT_CANCELLED",
      deliveryUserId: plan.learner.userId,
    },
    select: { htmlBody: true },
  });
  expect(email.htmlBody).toContain(OUTAGE_LINE);
});

it.each([
  ["placed and not held yet, it is still owed", "SCHEDULED" as const, SHARE],
  ["held, nothing is owed", "COMPLETED" as const, 0],
])(
  "once the plan's last session is the replacement: %s",
  async (_case, last, owed) => {
    const plan = await ruinedPlan();
    const later = (days: number) =>
      new Date(plan.hit.getTime() + days * DAY_MS);
    await addSession(plan, 3, later(14), "COMPLETED");
    await addSession(plan, 4, later(21), "COMPLETED");
    await addSession(
      plan,
      5,
      last === "SCHEDULED" ? new Date(Date.now() + 5 * DAY_MS) : later(28),
      last,
    );

    const cancelled = await learnerCancels(plan.learner, plan.appointmentId);

    // A plan with every session held has nothing left to cancel.
    expect(cancelled.status).toBe(owed > 0 ? 200 : 409);
    expect(await refundedPaise(plan.paymentId)).toBe(owed);
  },
);

it("the replacement is the session that runs last, even one the learner moved late, and the preview and the cancel agree on it", async () => {
  const plan = await seedHalfHeldPlan(new Date(Date.now() + 7 * DAY_MS));
  await declareOver(plan.hit, plan.host.userId);
  await addSession(
    plan,
    3,
    new Date(plan.hit.getTime() + 14 * DAY_MS),
    "COMPLETED",
  );
  const near = new Date(Date.now() + 3 * HOUR_MS);
  const last = new Date(Date.now() + 5 * DAY_MS);
  await addSession(plan, 4, near, "SCHEDULED");
  await addSession(plan, 5, last, "SCHEDULED");
  // The learner moved session 5 with an hour's notice.
  const movedAt = new Date(Date.now() - 2 * DAY_MS);
  await prisma.rescheduleRequest.create({
    data: {
      appointmentId: plan.appointmentId,
      initiatorRole: "LEARNER",
      initiatedById: plan.learner.userId,
      status: "ACCEPTED",
      createdAt: movedAt,
      expiresAt: movedAt,
      releasedOccurrenceIds: [],
      releasedSessions: [
        {
          ordinal: 5,
          startsAt: new Date(movedAt.getTime() + HOUR_MS).toISOString(),
        },
      ],
    },
  });
  // Three hours out pays half; the one that runs last is the outage's.
  const owed = SHARE / 2 + SHARE;

  expect(await learnerPreviews(plan.learner, plan.appointmentId)).toMatchObject(
    { estimatedRefundPaise: owed, outageRefundPaise: SHARE },
  );
  const cancelled = await learnerCancels(plan.learner, plan.appointmentId, {
    expectedRefundPaise: owed,
  });
  expect(cancelled.status).toBe(200);
  expect(await refundedPaise(plan.paymentId)).toBe(owed);
});

/** The learner's receipts that say a ruined session came back in full. */
const receiptsNamingOutage = (plan: SeededPlan) =>
  prisma.emailOutbox.count({
    where: {
      emailType: "REFUND_PROCESSED",
      deliveryUserId: plan.learner.userId,
      htmlBody: { contains: OUTAGE_LINE },
    },
  });

it.each([
  ["the whole of it, says the session came back in full", SHARE, 1],
  [
    "₹100 of it, does not, and neither does the drive that sends the rest",
    10_000,
    0,
  ],
])(
  "an operator's hand refund of an owed outage refund that pays %s",
  async (_case, byHand, named) => {
    const plan = await ruinedPlan();
    await payFromWallet(plan);
    await realRefundDoor();
    refundDoor.refundBookingPayment.mockRejectedValueOnce(new Error("down"));
    await learnerCancels(plan.learner, plan.appointmentId);
    const operator = await seedConsultee();

    await refundBookingPayment({
      paymentId: plan.paymentId,
      amountPaise: byHand,
      reason: "support refund",
      initiatedByUserId: operator.userId,
      settlesOwedByHand: true,
    });
    const marker = markerFromRow(
      await prisma.payment.findUniqueOrThrow({
        where: { id: plan.paymentId },
        select: REFUND_OWED_SELECT,
      }),
    );
    if (marker) await driveRefundOwed(marker);

    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
    expect(await receiptsNamingOutage(plan)).toBe(named);
  },
);

it("a ban pays every session not held in full, the ruined one once among them", async () => {
  const plan = await ruinedPlan();

  await banLearner(plan.learner.userId);
  await banLearner(plan.learner.userId);

  expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
});

it("a plan that reaches its end pays every session not held, the ruined one once among them", async () => {
  const plan = await ruinedPlan();
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt: new Date(Date.now() - HOUR_MS) },
  });

  await settleCancelledSessions();
  await settleCancelledSessions();

  expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
});

it("an organisation's plan returns the ruined session to its wallet, takes the same share off the expert's earning and the ledger, and names it on the receipt", async () => {
  const plan = await ruinedPlan();
  const billingAccountId = await payFromWallet(plan);
  await prisma.expertEarnings.create({
    data: {
      expertProfileId: plan.host.expertProfileId,
      paymentId: plan.paymentId,
      grossAmountPaise: BigInt(600_000),
      platformFeePaise: BigInt(120_000),
      expertSharePaise: BigInt(480_000),
      status: "PENDING",
    },
  });
  await realRefundDoor();

  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );

  const [wallet, earning, journals, receipt] = await Promise.all([
    prisma.billingAccount.findUniqueOrThrow({
      where: { id: billingAccountId },
      select: { walletBalancePaise: true },
    }),
    prisma.expertEarnings.findFirstOrThrow({
      where: { paymentId: plan.paymentId },
      select: { refundedSharePaise: true },
    }),
    prisma.ledgerTransaction.findMany({
      where: { paymentId: plan.paymentId },
      select: {
        entries: {
          select: {
            direction: true,
            amountPaise: true,
            account: { select: { kind: true } },
          },
        },
      },
    }),
    prisma.emailOutbox.findFirstOrThrow({
      where: {
        emailType: "REFUND_PROCESSED",
        deliveryUserId: plan.learner.userId,
      },
      select: { htmlBody: true },
    }),
  ]);
  expect(Number(wallet.walletBalancePaise)).toBe(SHARE);
  // The expert's 80% of the one session.
  expect(Number(earning.refundedSharePaise)).toBe(120_000);
  expect(
    journals
      .flatMap((j) => j.entries)
      .map((e) => `${e.direction} ${e.account.kind} ${Number(e.amountPaise)}`)
      .sort(),
  ).toEqual([
    "CREDIT WALLET 150000",
    "DEBIT EXPERT_PAYABLE 120000",
    "DEBIT PLATFORM_FEE 30000",
  ]);
  expect(receipt.htmlBody).toContain(OUTAGE_LINE);
});

it("a plan paid in referral credit queues the ruined session's credit for an operator, and returns nothing by itself", async () => {
  const plan = await ruinedPlan();
  await payInCredit(plan);

  const cancelled = await learnerCancels(plan.learner, plan.appointmentId);

  expect(cancelled).toMatchObject({
    status: 200,
    body: { refund: { requiresManualReview: true, rail: "CREDITS" } },
  });
  expect(
    await prisma.systemEvent.count({
      where: { correlationId: `partial-credit:${plan.paymentId}` },
    }),
  ).toBe(1);
  expect(await refundedPaise(plan.paymentId)).toBe(0);
});
