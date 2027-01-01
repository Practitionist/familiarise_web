/**
 * The go-live moment on real Postgres: money paid before it reaches no payout on either rail (batched, sent, paid
 * instantly or sent again), leaves the GST turnover, and is not promised on the expert's or the organisation's pages.
 */
// First: the payout doubles must be registered before any module below loads.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import "./harness-payout-mock-setup";
import prisma from "../../../lib/prisma";
import { openPayoutControlsForSuite } from "./harness-payout-controls";

import { financialYearPaymentWhere } from "../../../lib/compliance/gst-turnover";
import { buildExpertEarningsPayload } from "../../../lib/data/expert-earnings-analytics";
import { readEarningsSchedule } from "../../../lib/data/expert-earnings-schedule";
import { readExpertPayoutDetail } from "../../../lib/data/expert-payout-detail";
import { readExpertPayoutSetup } from "../../../lib/data/expert-payout-setup";
import { readOfferingStats } from "../../../lib/data/offering-stats";
import {
  readOrgPayout,
  readPayoutReadiness,
} from "../../../lib/data/org-payouts";
import { PRACTICE_PAYOUT_WORDS } from "../../../lib/dashboard/payout-failure-words";
import {
  createInstantPayout,
  createPayoutBatch,
  previewInstantPayout,
  processApprovedPayouts,
  processPayoutById,
  retryStagedExpertPayout,
} from "../../../lib/payments/payouts/payout-service";
import {
  createOrgPayoutBatch,
  createOrgPayoutBatches,
  getOrgPayoutEligibility,
  processOrgPayout,
  processPendingOrgPayouts,
} from "../../../lib/payments/payouts/org-payout-service";
import { assertPayoutBalance } from "../../../lib/payments/payouts/balance-preflight";
import { createRunFailureReporter } from "../../../lib/observability/run-failures";
import { releaseEarningsFromHold } from "../../../scripts/earnings/release-earnings";
import { HOUR_MS } from "./harness";
import {
  approvedOrgPayout,
  bellMessageFor,
  mintApproved,
  payoutOf,
  seedPayee,
  seedReadyEarning,
  seedReadyOrgShare,
} from "./harness-payout-failures";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { seedOrg } from "../enterprise/harness-receipt-disputes";

const { createPayout } = razorpayX;
const GO_LIVE = "2027-01-10T18:00:00+05:30";
const PRACTICE = new Date("2027-01-03T10:00:00+05:30");
const REAL = new Date("2027-01-12T10:00:00+05:30");
const SHARE = 80_000;

payoutDoublesForSuite();
openPayoutControlsForSuite();
beforeAll(() => {
  process.env.ENABLE_LIVE_PAYOUTS = "true";
});
afterAll(() => {
  delete process.env.ENABLE_LIVE_PAYOUTS;
});
beforeEach(() => {
  vi.mocked(assertPayoutBalance).mockImplementation(async () => ({
    ok: true,
    balancePaise: null,
  }));
});
const goLive = (at: string = GO_LIVE) => {
  process.env.PAYMENTS_LIVE_FROM = at;
};
afterEach(() => {
  delete process.env.PAYMENTS_LIVE_FROM;
});

/** The payment of an earning, captured at `at`; null leaves no capture time and dates it by its creation. */
const capture = (paymentId: string, at: Date, by: "capturedAt" | "createdAt") =>
  prisma.payment.update({
    where: { id: paymentId },
    data: { [by]: at },
    select: { id: true },
  });

/** An expert with one ₹800 practice earning and one ₹800 real one. */
async function seedMixed() {
  const { host, buyer } = await seedPayee();
  const one = () => seedReadyEarning(host.expertProfileId, buyer.userId, SHARE);
  const practice = await one();
  const real = await one();
  await capture(practice.paymentId, PRACTICE, "capturedAt");
  await capture(real.paymentId, REAL, "capturedAt");
  return { cp: host.expertProfileId, buyer, practice, real };
}

const earningOf = (id: string) =>
  prisma.expertEarnings.findUniqueOrThrow({
    where: { id },
    select: { status: true, payoutId: true },
  });

describe("the expert rail", () => {
  it("batches only what was paid after the moment, and nothing at all under a wrong value", async () => {
    const { cp, practice, real } = await seedMixed();
    goLive("10 January 2027, 6 pm");
    expect(await createPayoutBatch([cp])).toMatchObject({ minted: 0 });

    goLive();
    const payout = await mintApproved(cp);

    expect(Number(payout.amountPaise)).toBe(SHARE);
    expect((await earningOf(real.id)).payoutId).toBe(payout.id);
    expect(await earningOf(practice.id)).toEqual({
      status: "READY",
      payoutId: null,
    });
    await processPayoutById(payout.id);
    expect(createPayout).toHaveBeenCalledTimes(1);
  });

  it("dates a payment with no capture time by its creation", async () => {
    const { cp, practice, real } = await seedMixed();
    for (const [e, at] of [
      [practice, PRACTICE],
      [real, REAL],
    ] as const) {
      await prisma.payment.update({
        where: { id: e.paymentId },
        data: { capturedAt: null, createdAt: at },
      });
    }
    goLive();

    expect(Number((await mintApproved(cp)).amountPaise)).toBe(SHARE);
    expect((await earningOf(practice.id)).payoutId).toBeNull();
  });

  it("does not send a payout approved before the moment was set: its real part goes with the next one", async () => {
    const { cp, practice, real } = await seedMixed();
    const old = await mintApproved(cp);
    expect(Number(old.amountPaise)).toBe(2 * SHARE);

    goLive();
    await processPayoutById(old.id);

    expect(createPayout).not.toHaveBeenCalled();
    const failed = await payoutOf(old.id);
    expect(failed).toMatchObject({ status: "FAILED", providerPayoutId: null });
    expect(failed.failureReason).toMatch(/^BEFORE_GO_LIVE/);
    expect(await bellMessageFor(old.id)).toEqual([PRACTICE_PAYOUT_WORDS]);
    const page = await buildExpertEarningsPayload(cp);
    expect(page.payouts[0].failureLine).toBe(PRACTICE_PAYOUT_WORDS);
    const detail = await readExpertPayoutDetail({
      payoutId: old.id,
      expertProfileId: cp,
    });
    expect(detail?.failureLine).toBe(PRACTICE_PAYOUT_WORDS);

    const next = await mintApproved(cp);
    expect(Number(next.amountPaise)).toBe(SHARE);
    expect((await earningOf(real.id)).payoutId).toBe(next.id);
    expect((await earningOf(practice.id)).payoutId).toBeNull();
  });

  it("fails a practice payout whatever the balance, so it never keeps the run's real payouts back", async () => {
    const mixed = await seedMixed();
    const old = await mintApproved(mixed.cp);
    const other = await seedMixed();
    goLive();
    const real = await mintApproved(other.cp);
    // RazorpayX holds ₹800: enough for the real payout alone.
    vi.mocked(assertPayoutBalance).mockImplementation(async (paise) => ({
      ok: paise <= SHARE,
      balancePaise: SHARE,
    }));
    await prisma.expertPayout.updateMany({
      where: { id: { notIn: [old.id, real.id] }, status: "APPROVED" },
      data: { status: "CANCELLED" },
    });

    await processApprovedPayouts();

    expect((await payoutOf(old.id)).status).toBe("FAILED");
    expect((await payoutOf(real.id)).status).toBe("PROCESSING");
    expect(createPayout).toHaveBeenCalledTimes(1);
    const single = await seedMixed();
    delete process.env.PAYMENTS_LIVE_FROM;
    const one = await mintApproved(single.cp);
    goLive();
    await processPayoutById(one.id);
    expect((await payoutOf(one.id)).status).toBe("FAILED");
  });

  it("does not send again a payout whose first send was lost: it waits for a person", async () => {
    const { cp } = await seedMixed();
    const old = await mintApproved(cp);
    createPayout.mockRejectedValueOnce(new Error("socket hang up"));
    await processPayoutById(old.id);
    expect(createPayout).toHaveBeenCalledTimes(1);

    goLive();
    const failures = createRunFailureReporter("payments");
    expect(await retryStagedExpertPayout(old.id, failures)).toMatchObject({
      kind: "parked",
      cause: "BEFORE_GO_LIVE",
    });
    expect(createPayout).toHaveBeenCalledTimes(1);
  });

  it("pays instantly only what was paid after the moment, and nothing while live payouts have no moment", async () => {
    const { cp, real } = await seedMixed();
    await expect(createInstantPayout(cp)).rejects.toMatchObject({
      code: "PAYOUTS_DISABLED",
    });

    goLive();
    expect((await previewInstantPayout(cp)).payoutPaise).toBe(SHARE);
    const { payoutId, amountPaise } = await createInstantPayout(cp);

    expect(amountPaise).toBe(SHARE);
    expect((await earningOf(real.id)).payoutId).toBe(payoutId);
  });

  it("promises no practice money: it is in no total and no payout date, and its row says why", async () => {
    const { cp, practice, real } = await seedMixed();
    goLive();

    const page = await buildExpertEarningsPayload(cp);
    expect(page.totals.available).toBe(SHARE);
    expect(page.summary.readyEarnings).toBe(SHARE);
    expect(page.eligibility.readyAmount).toBe(SHARE);
    expect(
      Object.fromEntries(page.earnings.map((e) => [e.id, e.practice])),
    ).toEqual({ [practice.id]: true, [real.id]: false });
    const schedule = await readEarningsSchedule(cp, new Date());
    expect(schedule.reduce((sum, r) => sum + r.sharePaise, 0)).toBe(SHARE);
    expect((await readExpertPayoutSetup(cp)).readyAmount).toBe(SHARE);
    expect((await readOfferingStats(cp)).lifetimePaise).toBe(SHARE);
  });

  it("rings no 'available' bell for a practice earning that leaves its hold", async () => {
    const { cp, practice, real } = await seedMixed();
    await prisma.expertEarnings.updateMany({
      where: { id: { in: [practice.id, real.id] } },
      data: {
        status: "PENDING",
        holdUntilAt: new Date(Date.now() - HOUR_MS),
      },
    });
    goLive();

    await releaseEarningsFromHold();

    expect((await earningOf(practice.id)).status).toBe("READY");
    const { userId } = await prisma.expertProfile.findUniqueOrThrow({
      where: { id: cp },
      select: { userId: true },
    });
    const bells = await prisma.notificationOutbox.findMany({
      where: { recipients: { has: userId } },
      select: { payload: true },
    });
    expect(bells).toEqual([
      { payload: expect.objectContaining({ amountPaise: SHARE }) },
    ]);
  });
});

describe("the organisation rail", () => {
  /** A host organisation with one ₹800 practice share and one ₹800 real one. */
  async function seedOrgMixed() {
    const { orgId } = await seedOrg("WALLET");
    const { host } = await seedPayee();
    const one = () => seedReadyOrgShare(orgId, host.expertProfileId, SHARE);
    const practice = await one();
    const real = await one();
    await capture(practice.paymentId, PRACTICE, "capturedAt");
    await capture(real.paymentId, REAL, "capturedAt");
    return { orgId, practice, real };
  }
  const shareOf = (id: string) =>
    prisma.organizationEarnings.findUniqueOrThrow({
      where: { id },
      select: { orgPayoutId: true },
    });

  it("does not send a payout approved before the moment was set, and batches only the real share after it", async () => {
    const { orgId, practice, real } = await seedOrgMixed();
    const old = await approvedOrgPayout(orgId);
    goLive();

    await processOrgPayout(old);

    expect(createPayout).not.toHaveBeenCalled();
    const viewer = {
      id: "00000000-0000-7000-8000-000000000000",
      role: "OWNER",
    };
    expect(await readOrgPayout(orgId, old, viewer as never)).toMatchObject({
      status: "FAILED",
      failedBecause: "practice",
    });

    expect(await readPayoutReadiness(orgId)).toMatchObject({
      amountPaise: SHARE,
      bookings: 1,
    });
    expect(await getOrgPayoutEligibility(orgId)).toMatchObject({
      readyAmount: SHARE,
    });
    const { payoutId } = await createOrgPayoutBatch(
      orgId,
      new Date(Date.now() - 24 * HOUR_MS),
      new Date(Date.now() + 24 * HOUR_MS),
    );
    expect((await shareOf(real.id)).orgPayoutId).toBe(payoutId);
    expect((await shareOf(practice.id)).orgPayoutId).toBeNull();
  });

  it("fails a practice payout whatever the balance, in the run and alone, so the real one goes", async () => {
    const mixed = await seedOrgMixed();
    const old = await approvedOrgPayout(mixed.orgId);
    const alone = await seedOrgMixed();
    const one = await approvedOrgPayout(alone.orgId);
    const other = await seedOrgMixed();
    goLive();
    const real = await approvedOrgPayout(other.orgId);
    vi.mocked(assertPayoutBalance).mockImplementation(async (paise) => ({
      ok: paise <= SHARE,
      balancePaise: SHARE,
    }));
    await prisma.organizationPayout.updateMany({
      where: { id: { notIn: [old, one, real] }, status: "APPROVED" },
      data: { status: "CANCELLED" },
    });
    const statusOf = async (id: string) =>
      (
        await prisma.organizationPayout.findUniqueOrThrow({
          where: { id },
          select: { status: true },
        })
      ).status;

    await processOrgPayout(one);
    expect(await statusOf(one)).toBe("FAILED");
    await processPendingOrgPayouts();

    expect(await statusOf(old)).toBe("FAILED");
    expect(await statusOf(real)).toBe("PROCESSING");
    expect(createPayout).toHaveBeenCalledTimes(1);
  });

  it("the weekly run passes an organisation that has only practice money", async () => {
    const { orgId, real } = await seedOrgMixed();
    // A first payout, so the organisation has an account a batch may pay; the shares then wait again.
    const first = await approvedOrgPayout(orgId);
    await prisma.organizationEarnings.updateMany({
      where: { orgPayoutId: first },
      data: { orgPayoutId: null, status: "READY" },
    });
    await prisma.organizationEarnings.delete({ where: { id: real.id } });
    goLive();

    await createOrgPayoutBatches({
      periodEnd: new Date(Date.now() + HOUR_MS),
    });

    expect(
      await prisma.organizationPayout.count({
        where: { organizationId: orgId, id: { not: first } },
      }),
    ).toBe(0);
  });
});

it("leaves practice payments out of the GST turnover, and counts every payment under a wrong value", async () => {
  const { practice, real } = await seedMixed();
  const ids = [practice.paymentId, real.paymentId];
  await prisma.payment.updateMany({
    where: { id: { in: ids } },
    data: { isMockPayment: false },
  });
  const counted = async () =>
    (
      await prisma.payment.findMany({
        where: {
          AND: [
            { id: { in: ids } },
            financialYearPaymentWhere(new Date("2026-04-01T00:00:00+05:30")),
          ],
        },
        select: { id: true },
      })
    ).map((p) => p.id);

  expect(await counted()).toHaveLength(2);
  goLive("soon");
  expect(await counted()).toHaveLength(2);
  goLive();
  expect(await counted()).toEqual([real.paymentId]);
});
