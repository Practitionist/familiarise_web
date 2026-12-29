/**
 * An item a person answers holds a payment's pay while its payout is claimed and staged but not sent, on real
 * Postgres. Until the gateway request starts the payout is cancelled whole: nothing reaches the bank, and its tax,
 * its place in the day and the debt it recovered are undone. Once the request has started the payout stays, and so
 * does the item. A ₹6,000 plan of four paid in referral credit, the expert's ₹1,200 a session.
 */
// First: the payout doubles must be registered before any module below loads.
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./harness-payout-mock-setup";
vi.mock("../../../lib/payments/payouts/payout-controls", async () =>
  (
    await vi.importActual<typeof import("./harness-payout-mocks")>(
      "./harness-payout-mocks",
    )
  ).sendStartMock(),
);
import prisma, { type Tx } from "../../../lib/prisma";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import {
  openCreditItemsOn,
  recordPartialCreditTx,
} from "../../../lib/payments/operations/partial-credit";
import {
  markExpertSendStarting,
  markOrgSendStarting,
} from "../../../lib/payments/payouts/payout-controls";
import { processOrgPayout } from "../../../lib/payments/payouts/org-payout-service";
import {
  createPayoutBatch,
  processPayoutById,
} from "../../../lib/payments/payouts/payout-service";
import { seedOrgWithExpert } from "../enterprise/harness-org";
import { seedUser } from "../seed";
import { firstCommitsWhileSecondWaits, HOUR_MS, seedLearner } from "./harness";
import { openPayoutControlsForSuite } from "./harness-payout-controls";
import {
  approvedOrgPayout,
  mintApproved,
  payoutOf,
  seedReadyEarning,
  seedVerifiedAccount,
} from "./harness-payout-failures";
import {
  payoutDoublesForSuite,
  razorpayX,
  sendStart,
} from "./harness-payout-mocks";
import { balancePaise, seedDebt } from "./harness-payouts";
import { payInCredit, seedLivePlan } from "./harness-plan-sessions";

openPayoutControlsForSuite();
payoutDoublesForSuite();
beforeEach(() => {
  sendStart.before = null;
});

const SHARE = 120_000;
const THREE = 3 * SHARE;
const OTHER = 80_000;
const DEBT = 100_000;
const weeksAgo = (weeks: number) =>
  new Date(Date.now() - weeks * 7 * 24 * HOUR_MS);

/** The credit-paid plan has ended with every session recorded as held; the fourth share is not released yet. */
async function endedCreditPlan() {
  const plan = await seedLivePlan([5, 4, 3, 2].map(weeksAgo));
  await payInCredit(plan);
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { completionStatus: "COMPLETED", outcome: "HELD" },
  });
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "COMPLETED" },
  });
  await prisma.expertEarnings.createMany({
    data: [0, 1, 2, 3].map((cycleOrdinal) => ({
      expertProfileId: plan.host.expertProfileId,
      paymentId: plan.paymentId,
      grossAmountPaise: BigInt(150_000),
      platformFeePaise: BigInt(30_000),
      expertSharePaise: BigInt(SHARE),
      cycleOrdinal,
      status: cycleOrdinal < 3 ? ("READY" as const) : ("PENDING" as const),
      holdUntilAt: new Date(
        Date.now() + (cycleOrdinal < 3 ? -HOUR_MS : 24 * HOUR_MS),
      ),
    })),
  });
  return plan;
}
type Plan = Awaited<ReturnType<typeof endedCreditPlan>>;

/** Staff rule that the expert missed the fourth session, whose credit a person then returns. */
const fourthMissed = async (plan: Plan) =>
  overturnSessionOutcome({
    occurrenceId: plan.occurrenceIds[3],
    outcome: "HOST_ABSENT",
    actorUserId: (await seedUser("ADMIN")).userId,
  });

const sharesOf = async (plan: Plan) =>
  (
    await prisma.expertEarnings.findMany({
      where: { paymentId: plan.paymentId },
      orderBy: { cycleOrdinal: "asc" },
      select: { status: true },
    })
  ).map((r) => r.status);
const openItems = async (plan: Plan) =>
  (await openCreditItemsOn(prisma, [plan.paymentId])).length;

/** The expert's ₹3,600 beside another sale's ₹800 in one approved payout that takes back a ₹1,000 debt. */
async function expertClaim() {
  const plan = await endedCreditPlan();
  const { expertProfileId } = plan.host;
  await seedVerifiedAccount(expertProfileId);
  await seedDebt(expertProfileId, DEBT);
  await seedReadyEarning(expertProfileId, (await seedLearner()).userId, OTHER);
  const payout = await mintApproved(expertProfileId);
  expect(payout.amountPaise).toBe(THREE + OTHER);
  expect(await balancePaise("EXPERT_RECEIVABLE", expertProfileId)).toBe(0);
  return { plan, expertProfileId, payout };
}

/** The same plan's ₹900 for the organisation in one approved payout. */
async function orgClaim() {
  const plan = await endedCreditPlan();
  const { orgId } = await seedOrgWithExpert(plan.host);
  await prisma.organizationEarnings.create({
    data: {
      organizationId: orgId,
      paymentId: plan.paymentId,
      grossAmountPaise: BigInt(600_000),
      platformFeePaise: BigInt(0),
      orgSharePaise: BigInt(90_000),
      expertSharePaise: BigInt(480_000),
      platformBpsApplied: 2_000,
      orgBpsApplied: 1_500,
      expertBpsApplied: 6_500,
      status: "READY",
      holdUntilAt: new Date(Date.now() - HOUR_MS),
    },
  });
  return { plan, payoutId: await approvedOrgPayout(orgId) };
}
/** The item alone: a ruling on a plan's session takes the organisation's share back before it asks. */
const queueReturn = (plan: Plan) => (tx: Tx) =>
  recordPartialCreditTx(tx, {
    paymentId: plan.paymentId,
    cause: "database tier",
    occurrenceId: plan.occurrenceIds[3],
  });
const orgPayoutOf = (id: string) =>
  prisma.organizationPayout.findUniqueOrThrow({ where: { id } });
const orgShareStatus = async (plan: Plan) =>
  (
    await prisma.organizationEarnings.findFirstOrThrow({
      where: { paymentId: plan.paymentId },
    })
  ).status;

describe("the expert's payout", () => {
  it("claimed and staged when the fourth session is ruled missed: nothing is sent, and the claim's tax and debt are undone", async () => {
    const { plan, expertProfileId, payout } = await expertClaim();
    sendStart.before = async () => {
      const staged = await payoutOf(payout.id);
      expect(Number(staged.tdsAmountPaise)).toBeGreaterThan(0);
      expect(staged.dailyCapAdmittedAt).not.toBeNull();
      await fourthMissed(plan);
    };

    await processPayoutById(payout.id);

    expect(razorpayX.createPayout).not.toHaveBeenCalled();
    const undone = await payoutOf(payout.id);
    expect({
      status: undone.status,
      tds: Number(undone.tdsAmountPaise),
      net: undone.netAmountPaise,
      deducted: undone.tdsDeductedAt,
      admitted: undone.dailyCapAdmittedAt,
      fund: undone.sentFundAccountId,
      started: undone.sendStartedAt,
    }).toEqual({
      status: "CANCELLED",
      tds: 0,
      net: null,
      deducted: null,
      admitted: null,
      fund: null,
      started: null,
    });
    expect(await balancePaise("EXPERT_RECEIVABLE", expertProfileId)).toBe(DEBT);
    expect(await sharesOf(plan)).toEqual(["HELD", "HELD", "HELD", "HELD"]);
    expect(await openItems(plan)).toBe(1);

    // The other sale waits for nobody.
    await createPayoutBatch([expertProfileId]);
    const next = await prisma.expertPayout.findFirstOrThrow({
      where: { expertProfileId, status: { in: ["PENDING", "APPROVED"] } },
    });
    expect(next.amountPaise).toBe(OTHER);
  });

  it("stays when its request started before the ruling, and the item stays for a person", async () => {
    const { plan, payout } = await expertClaim();
    razorpayX.createPayout.mockImplementation(async () => {
      await fourthMissed(plan);
      return { id: `pout_${payout.id}`, status: "processing" };
    });

    expect(await processPayoutById(payout.id)).toMatchObject({ success: true });

    expect((await payoutOf(payout.id)).status).toBe("PROCESSING");
    expect(await sharesOf(plan)).toEqual([
      "BATCHED",
      "BATCHED",
      "BATCHED",
      "HELD",
    ]);
    expect(await openItems(plan)).toBe(1);
  });
});

describe("the organisation's payout", () => {
  beforeEach(() => vi.stubEnv("ENABLE_LIVE_PAYOUTS", "true"));

  it("claimed and dated when the item is written: nothing is sent", async () => {
    const { plan, payoutId } = await orgClaim();
    sendStart.before = async () => {
      expect((await orgPayoutOf(payoutId)).tdsDeductedAt).not.toBeNull();
      await prisma.$transaction(queueReturn(plan));
    };

    await processOrgPayout(payoutId);

    expect(razorpayX.createPayout).not.toHaveBeenCalled();
    expect(await orgPayoutOf(payoutId)).toMatchObject({
      status: "CANCELLED",
      tdsDeductedAt: null,
      sentFundAccountId: null,
      sendStartedAt: null,
    });
    expect(await orgShareStatus(plan)).toBe("HELD");
  });

  it("stays when its request started first, and the item stays for a person", async () => {
    const { plan, payoutId } = await orgClaim();
    razorpayX.createPayout.mockImplementation(async () => {
      await prisma.$transaction(queueReturn(plan));
      return { id: `pout_${payoutId}`, status: "processing" };
    });

    await processOrgPayout(payoutId);

    expect((await orgPayoutOf(payoutId)).status).toBe("PROCESSING");
    expect(await orgShareStatus(plan)).toBe("BATCHED");
    expect(await openItems(plan)).toBe(1);
  });
});

/** Both transactions open at once: the later one waits on the payout row and reads what the first one left. */
describe.each(["expert", "organisation"] as const)(
  "the hold and the %s's send start on two connections",
  (rail) => {
    const unsent = { status: "PROCESSING", sendStartedAt: null } as const;
    const started = { sendStartedAt: new Date() };

    /** A payout claimed and never sent: its real start mark, that mark's write on an open transaction, and the item's transaction. */
    async function claimed() {
      if (rail === "expert") {
        const { plan, expertProfileId, payout } = await expertClaim();
        const { id } = payout;
        await prisma.expertPayout.update({ where: { id }, data: unsent });
        return {
          hold: queueReturn(plan),
          mark: () =>
            markExpertSendStarting(
              prisma,
              { id, expertProfileId },
              unsent,
              async () => true,
            ),
          markOn: (tx: Tx) =>
            tx.expertPayout.updateMany({
              where: { id, ...unsent },
              data: started,
            }),
          status: async () => (await payoutOf(id)).status,
        };
      }
      const { plan, payoutId: id } = await orgClaim();
      await prisma.organizationPayout.update({ where: { id }, data: unsent });
      return {
        hold: queueReturn(plan),
        mark: () => markOrgSendStarting(prisma, id, unsent, async () => true),
        markOn: (tx: Tx) =>
          tx.organizationPayout.updateMany({
            where: { id, ...unsent },
            data: started,
          }),
        status: async () => (await orgPayoutOf(id)).status,
      };
    }

    it("the hold first: the start finds the payout gone", async () => {
      const { hold, mark, status } = await claimed();
      const [held, start] = await firstCommitsWhileSecondWaits(hold, mark);
      expect(held.status).toBe("fulfilled");
      expect(start).toMatchObject({ value: { kind: "refused", why: "MOVED" } });
      expect(await status()).toBe("CANCELLED");
    });

    it("the start first: the hold leaves the payout", async () => {
      const { hold, markOn, status } = await claimed();
      const [start, held] = await firstCommitsWhileSecondWaits(markOn, hold);
      expect(start).toMatchObject({ value: { count: 1 } });
      expect(held.status).toBe("fulfilled");
      expect(await status()).toBe("PROCESSING");
    });
  },
);
