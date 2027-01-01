/**
 * A practice purchase is no first purchase, on real Postgres: after the go-live moment the buyer can use a friend's
 * code, gets the welcome offer, and the expert's fee follows the first real sale. Nothing changes while no moment is set.
 */
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";

import { planB2cPlatformFeePaise } from "../../../lib/payments/pricing/platform-fee";
import {
  assertWelcomeDiscountFree,
  releasePracticeWelcomeDiscount,
  resolveCheckoutAttribution,
} from "../../../lib/referrals/attribution";
import { recordExpertCustomerRelationship } from "../../../lib/referrals/capture";
import { applyReferralCode } from "../../../lib/referrals/service";
import { runVestReferralCredits } from "../../../lib/referrals/vesting";
import prisma from "../../../lib/prisma";
import { seedHost } from "../booking/harness";
import { wholeSecond } from "../../fixtures/whole-second";
import { seedUser } from "../seed";

const MOMENT = wholeSecond(Date.now() - 60_000);
const BEFORE = new Date(MOMENT.getTime() - 3_600_000);
const AFTER = new Date();

beforeAll(async () => {
  const live = {
    isActive: true,
    isPaused: false,
    monthlyBudgetPaise: 1_000_000_000,
    currentMonthSpentPaise: 0,
    minOrderPaise: 50_000,
  };
  await prisma.referralProgramConfig.upsert({
    where: { id: "singleton" },
    create: { id: "singleton", ...live },
    update: live,
  });
  await prisma.platformFeeSchedule.create({
    data: {
      marketplaceBps: 2_000,
      ownLinkBps: 500,
      effectiveFrom: new Date("2020-01-01T00:00:00Z"),
      approvedAt: new Date("2020-01-01T00:00:00Z"),
      makerUserId: randomUUID(),
      checkerUserId: randomUUID(),
      reason: "database tier",
    },
  });
});
afterAll(async () => {
  await prisma.referralProgramConfig.deleteMany();
  await prisma.platformFeeSchedule.deleteMany();
});
beforeEach(() => vi.stubEnv("PAYMENTS_LIVE_FROM", MOMENT.toISOString()));
afterEach(() => vi.unstubAllEnvs());

const purchase = (
  userId: string,
  at: Date,
  welcomeDiscountPaise?: number,
  paymentStatus: "SUCCEEDED" | "PENDING" = "SUCCEEDED",
) =>
  prisma.payment.create({
    data: {
      amountPaise: 100_000,
      originalAmountPaise: 100_000,
      paymentMethod: "CARD",
      paymentIntent: `order_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus,
      capturedAt: paymentStatus === "SUCCEEDED" ? at : null,
      createdAt: at,
      welcomeDiscountPaise,
      legs: { create: { source: "CARD", amountPaise: 100_000 } },
      userId,
    },
    select: { id: true },
  });
const friendsCode = async () => {
  const { userId } = await seedUser();
  const code = `DB${randomUUID().slice(0, 8)}`;
  await prisma.referralCode.create({ data: { userId, code } });
  return code;
};
const attribution = (
  buyerUserId: string,
  host: { expertProfileId: string; userId: string },
) =>
  resolveCheckoutAttribution(prisma, {
    buyerUserId,
    expertProfileId: host.expertProfileId,
    expertUserId: host.userId,
    viaToken: null,
    orgFunded: false,
    hasDiscountCode: false,
  });

it.each([
  ["a practice purchase does not stop a friend's code", "set", BEFORE, true],
  ["a real one does", "set", AFTER, false],
  ["nothing changes while no moment is set", "", BEFORE, false],
])("%s", async (_, moment, boughtAt, applies) => {
  if (!moment) vi.stubEnv("PAYMENTS_LIVE_FROM", "");
  const { userId } = await seedUser();
  await purchase(userId, boughtAt);
  const referral = await applyReferralCode(userId, await friendsCode());
  expect(referral !== null).toBe(applies);
});

it("the welcome offer waits for the first real purchase, though a practice one used it", async () => {
  const buyer = await seedUser();
  const host = await seedHost();
  await applyReferralCode(buyer.userId, await friendsCode());
  await purchase(buyer.userId, BEFORE, 10_000);
  const offer = await attribution(buyer.userId, host);
  expect(offer).toMatchObject({ source: "CONSUMER_REFERRAL" });
  expect(offer.welcomeDiscount).not.toBeNull();
  await expect(
    assertWelcomeDiscountFree(prisma, buyer.userId, []),
  ).resolves.toBeUndefined();
  // The database allows one live order with the offer: the practice one gives its place up.
  await releasePracticeWelcomeDiscount(prisma, buyer.userId);
  await purchase(buyer.userId, AFTER, 10_000);
  await expect(
    assertWelcomeDiscountFree(prisma, buyer.userId, []),
  ).rejects.toMatchObject({ code: "WELCOME_DISCOUNT_IN_USE" });
  expect((await attribution(buyer.userId, host)).source).toBe("MARKETPLACE");
});

it("an unpaid order from before the moment keeps the offer until it is paid or given up", async () => {
  const { userId } = await seedUser();
  const order = await purchase(userId, BEFORE, 10_000, "PENDING");
  await expect(
    assertWelcomeDiscountFree(prisma, userId, []),
  ).rejects.toMatchObject({ code: "WELCOME_DISCOUNT_IN_USE" });
  await releasePracticeWelcomeDiscount(prisma, userId);
  const at = async () =>
    (await prisma.payment.findUniqueOrThrow({ where: { id: order.id } }))
      .referralReleasedAt;
  expect(await at()).toBeNull();
  // Paid before the moment after all, it is a practice purchase like any other.
  await prisma.payment.update({
    where: { id: order.id },
    data: { paymentStatus: "SUCCEEDED", capturedAt: BEFORE },
  });
  await releasePracticeWelcomeDiscount(prisma, userId);
  expect(await at()).not.toBeNull();
});

it("someone whose code went with a practice purchase can use a friend's code once more, and its reward is new", async () => {
  const buyer = await seedUser();
  const first = await applyReferralCode(buyer.userId, await friendsCode());
  const { id: paymentId } = await purchase(buyer.userId, BEFORE);
  await prisma.referral.update({
    where: { id: first!.id },
    data: {
      status: "QUALIFYING",
      qualifiedAt: BEFORE,
      qualifyingPaymentId: paymentId,
    },
  });
  await runVestReferralCredits({ limit: 200 });

  const second = await applyReferralCode(buyer.userId, await friendsCode());
  expect(second).toMatchObject({
    id: first!.id,
    status: "SIGNED_UP",
    voidReason: null,
    qualifyingPaymentId: null,
  });
  expect(
    await prisma.referralCredit.count({ where: { referralId: first!.id } }),
  ).toBe(0);
  // Each start rings once, with its own friend's name.
  expect(
    await prisma.notificationOutbox.count({
      where: { entityRef: `referral:${first!.id}` },
    }),
  ).toBe(2);
  // Used once after the moment, it is used.
  expect(await applyReferralCode(buyer.userId, await friendsCode())).toBeNull();
});

it("the expert's fee follows the first real sale, not the practice one", async () => {
  const buyer = await seedUser();
  const host = await seedHost();
  const sold = (firstPaymentId: string, source: "OWN_LINK" | "MARKETPLACE") =>
    prisma.$transaction((tx) =>
      recordExpertCustomerRelationship(tx, {
        expertProfileId: host.expertProfileId,
        buyerUserId: buyer.userId,
        source,
        firstPaymentId,
      }),
    );
  const fee = () =>
    planB2cPlatformFeePaise(
      prisma,
      {
        id: randomUUID(),
        userId: buyer.userId,
        platformFeeBps: null,
        attributionSource: null,
      },
      host.expertProfileId,
      100_000,
    );
  const source = async () => (await attribution(buyer.userId, host)).source;
  await sold((await purchase(buyer.userId, BEFORE)).id, "OWN_LINK");
  expect(await source()).toBe("MARKETPLACE");
  expect(await fee()).toBe(20_000);

  const real = await purchase(buyer.userId, AFTER);
  await sold(real.id, "OWN_LINK");
  expect(await source()).toBe("OWN_LINK");
  expect(await fee()).toBe(5_000);
  // The first real sale stays the first.
  await sold((await purchase(buyer.userId, AFTER)).id, "MARKETPLACE");
  expect(
    await prisma.expertCustomerRelationship.findMany({
      where: { buyerUserId: buyer.userId },
      select: { source: true, firstPaymentId: true },
    }),
  ).toEqual([{ source: "OWN_LINK", firstPaymentId: real.id }]);
});
