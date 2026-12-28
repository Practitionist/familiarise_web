/**
 * The retry of a referral step that failed at capture, on real Postgres: it records who owns the buyer as of the
 * capture and removes its record in one commit, and a second run finds nothing left to do.
 */
import { expect, it } from "vitest";
import prisma from "../../../lib/prisma";
import { REFERRAL_RETRY_SCOPE } from "../../../lib/referrals/capture";
import { retryOwedReferralCaptures } from "../../../lib/referrals/capture-retry";
import { hasVestReferralWork } from "../../../lib/referrals/vesting";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
} from "../booking/harness";

const run = () =>
  retryOwedReferralCaptures({ limit: 50, outOfTime: () => false });

it("runs the owed step once and removes its record", async () => {
  const host = await seedHost();
  const learner = await seedLearner();
  const startsAt = futureAt(5, 10);
  const { payment } = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      payment: { status: "SUCCEEDED" },
    },
  );
  const paymentId = payment!.id;
  await prisma.idempotencyRecord.create({
    data: {
      scope: REFERRAL_RETRY_SCOPE,
      key: paymentId,
      userId: learner.userId,
      requestHash: paymentId,
      expiresAt: futureAt(30, 0),
    },
  });
  expect(await hasVestReferralWork(prisma, new Date(), () => false)).toBe(true);

  expect((await run()).failures).toEqual([]);

  expect(
    await prisma.expertCustomerRelationship.findMany({
      where: { buyerUserId: learner.userId },
      select: { expertProfileId: true, firstPaymentId: true },
    }),
  ).toEqual([
    { expertProfileId: host.expertProfileId, firstPaymentId: paymentId },
  ]);
  const left = () =>
    prisma.idempotencyRecord.count({
      where: { scope: REFERRAL_RETRY_SCOPE, key: paymentId },
    });
  expect(await left()).toBe(0);

  await run();
  expect(
    await prisma.expertCustomerRelationship.count({
      where: { buyerUserId: learner.userId },
    }),
  ).toBe(1);
});
