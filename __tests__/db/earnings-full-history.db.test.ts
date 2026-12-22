/**
 * The expert's earnings past one page, on real Postgres: the attribution and
 * repeat-learner figures cover every row of an account with over 1,000, by the
 * same rules row by row, and the (createdAt, id) cursor walks rows of one
 * instant without a skip or a repeat.
 */
import { randomUUID } from "node:crypto";
import type { EarningStatus, PaymentAttributionSource } from "@prisma/client";

import { newId } from "../../lib/ids/new-id";
import prisma from "../../lib/prisma";
import { readAttributionAndRepeatStats } from "../../lib/data/consultant-earnings-analytics";
import { readPersonalEarningsPage } from "../../lib/data/consultant-earnings-history";
import { seedConsultee, seedHost } from "./booking/harness";

type Seed = {
  userId: string;
  attributionSource?: PaymentAttributionSource;
  organizationId?: string;
  status?: EarningStatus;
  sharePaise?: number;
  /** A second earning on the same payment. */
  secondCycle?: boolean;
  createdAt?: Date;
};

/** Bulk rows in one transaction, so the deferred payment-legs check sees both sides. */
async function seedEarnings(expertProfileId: string, seeds: Seed[]) {
  const rows = seeds.map((seed) => ({ ...seed, paymentId: newId() }));
  await prisma.$transaction(async (tx) => {
    await tx.payment.createMany({
      data: rows.map((r) => ({
        id: r.paymentId,
        amountPaise: BigInt(1_000),
        originalAmountPaise: BigInt(1_000),
        paymentMethod: "CARD",
        paymentIntent: `order_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
        paymentStatus: "SUCCEEDED",
        userId: r.userId,
        organizationId: r.organizationId,
        attributionSource: r.attributionSource,
        isMockPayment: true,
      })),
    });
    await tx.paymentLeg.createMany({
      data: rows.map((r) => ({
        paymentId: r.paymentId,
        source: "CARD" as const,
        amountPaise: BigInt(1_000),
      })),
    });
    await tx.expertEarnings.createMany({
      data: rows.flatMap((r) =>
        (r.secondCycle ? [0, 1] : [null]).map((cycleOrdinal) => ({
          expertProfileId,
          paymentId: r.paymentId,
          cycleOrdinal,
          grossAmountPaise: BigInt(1_000),
          platformFeePaise: BigInt(200),
          expertSharePaise: BigInt(r.sharePaise ?? 800),
          status: r.status ?? "READY",
          createdAt: r.createdAt,
        })),
      ),
    });
  });
  return rows.map((r) => r.paymentId);
}

/** An earning is inserted unreversed; its reversal is a later change. */
const reverse = (paymentId: string, paise: number) =>
  prisma.$executeRaw`UPDATE "ExpertEarnings" SET "refundedSharePaise" = ${BigInt(paise)} WHERE "paymentId" = ${paymentId}::uuid`;

it("covers every earning of an account with over 1,000, by the row rules", async () => {
  const host = await seedHost();
  const [once, twice, sponsored] = await Promise.all([
    seedConsultee(),
    seedConsultee(),
    seedConsultee(),
  ]);
  const { id: organizationId } = await prisma.organization.create({
    data: {
      name: "Database tier buyer",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
    },
    select: { id: true },
  });

  const [, partly, overReversed] = await seedEarnings(host.expertProfileId, [
    // One payment, two earnings: one booking for the learner and for the count.
    { userId: once.userId, secondCycle: true },
    { userId: twice.userId, sharePaise: 500 },
    // Reversed past its share: it counts as zero, never below.
    { userId: twice.userId, sharePaise: 100 },
    { userId: twice.userId, attributionSource: "OWN_LINK", sharePaise: 300 },
    { userId: twice.userId, status: "REFUNDED", sharePaise: 9_999 },
    // An organisation's own-link payment is own link; its other payments are in neither figure.
    {
      userId: sponsored.userId,
      organizationId,
      attributionSource: "OWN_LINK",
      sharePaise: 70,
    },
    { userId: sponsored.userId, organizationId, sharePaise: 5_000 },
    // Over 1,000 newer rows by one learner push the rows above out of any newest-1,000 read.
    ...Array.from({ length: 1_050 }, () => ({
      userId: twice.userId,
      attributionSource: "MARKETPLACE" as const,
      sharePaise: 1,
      createdAt: new Date(Date.now() + 60_000),
    })),
  ]);
  await reverse(partly, 200);
  await reverse(overReversed, 150);

  expect(
    await readAttributionAndRepeatStats(host.expertProfileId, undefined),
  ).toEqual({
    attributionBreakdown: {
      ownLinkPaise: 370,
      marketplacePaise: 1_600 + 300 + 0 + 1_050,
      ownLinkCount: 2,
      marketplaceCount: 1_053,
    },
    repeatLearnerStats: {
      repeatLearners: 1,
      totalLearners: 2,
      repeatLearnerRate: 50,
    },
  });

  const personal = await readAttributionAndRepeatStats(
    host.expertProfileId,
    null,
  );
  expect(personal.attributionBreakdown).toMatchObject({
    ownLinkPaise: 300,
    ownLinkCount: 1,
    marketplaceCount: 1_053,
  });
  const orgOnly = await readAttributionAndRepeatStats(
    host.expertProfileId,
    organizationId,
  );
  expect(orgOnly).toEqual({
    attributionBreakdown: {
      ownLinkPaise: 70,
      marketplacePaise: 0,
      ownLinkCount: 1,
      marketplaceCount: 0,
    },
    repeatLearnerStats: {
      repeatLearners: 0,
      totalLearners: 0,
      repeatLearnerRate: null,
    },
  });
});

it("answers zeros for an expert with no earnings", async () => {
  const host = await seedHost();
  expect(
    await readAttributionAndRepeatStats(host.expertProfileId, null),
  ).toMatchObject({
    attributionBreakdown: { ownLinkPaise: 0, marketplaceCount: 0 },
    repeatLearnerStats: { totalLearners: 0, repeatLearnerRate: null },
  });
});

it("walks one bucket through rows of one instant, each once and newest first", async () => {
  const host = await seedHost();
  const buyer = await seedConsultee();
  const shared = new Date("2026-06-01T10:00:00.123Z");
  await seedEarnings(host.expertProfileId, [
    ...Array.from({ length: 5 }, () => ({
      userId: buyer.userId,
      createdAt: shared,
    })),
    { userId: buyer.userId, createdAt: new Date("2026-06-02T10:00:00Z") },
    { userId: buyer.userId, createdAt: shared, status: "PENDING" },
  ]);
  const expected = await prisma.expertEarnings.findMany({
    where: { expertProfileId: host.expertProfileId, status: "READY" },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true },
  });

  const seen: string[] = [];
  let cursor: { createdAt: Date; id: string } | null = null;
  do {
    const page: Awaited<ReturnType<typeof readPersonalEarningsPage>> =
      await readPersonalEarningsPage(
        host.expertProfileId,
        { bucket: "AVAILABLE" },
        cursor,
        2,
      );
    seen.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);

  expect(seen).toEqual(expected.map((r) => r.id));
  expect(seen).toHaveLength(6);
});
