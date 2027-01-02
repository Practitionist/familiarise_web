/**
 * RazorpayX's own fee on a payout, on real Postgres and both rails: it leaves the balance with the payout, so it is
 * booked once from RazorpayX's figures, whoever reports them first, and comes back with a payout the bank returns.
 */
import { describe, expect, it } from "vitest";
import "./harness-discovery";
import "./harness-payout-mock-setup";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { logWebhookEvent } from "../../../lib/webhooks/event-log";
import { processRazorpayWebhookEvent } from "../../../app/api/webhooks/razorpay-dispatch";
import { debitAccountFingerprint } from "../../../lib/payments/payouts/razorpay-payouts";
import { reconcilePayoutStatus } from "../../../scripts/payouts/reconcile-payout-status";
import { seedHost } from "./harness";
import { payoutDoublesForSuite, razorpayX } from "./harness-payout-mocks";
import { journals } from "./harness-payouts";

payoutDoublesForSuite();

const NET = 80_000;
// ₹5.90 with ₹0.90 of GST in it.
const FEE = { fees: 590, tax: 90 };
const FEE_JOURNAL = [
  "CREDIT CASH 590",
  "DEBIT GATEWAY_FEE 500",
  "DEBIT GST_INPUT_CREDIT 90",
];
const RETURN_JOURNAL = [
  "CREDIT GATEWAY_FEE 500",
  "CREDIT GST_INPUT_CREDIT 90",
  "DEBIT CASH 590",
];

const gatewayId = () => `pout_dbtier_${randomUUID()}`;

const RAILS = {
  expert: async () => {
    const host = await seedHost();
    const providerPayoutId = gatewayId();
    const { id } = await prisma.expertPayout.create({
      data: {
        expertProfileId: host.expertProfileId,
        provider: "RAZORPAY",
        providerPayoutId,
        amountPaise: BigInt(NET),
        netAmountPaise: BigInt(NET),
        status: "PROCESSING",
        method: "BANK_TRANSFER",
        idempotencyKey: `payout_dbtier_${randomUUID()}`,
        debitAccountHash: debitAccountFingerprint(),
      },
      select: { id: true },
    });
    return {
      id,
      providerPayoutId,
      status: async () =>
        (await prisma.expertPayout.findUniqueOrThrow({ where: { id } })).status,
    };
  },
  organisation: async () => {
    const org = await prisma.organization.create({
      data: {
        name: `db-tier-${randomUUID()}`,
        slug: `db-tier-${randomUUID()}`,
      },
    });
    const providerPayoutId = gatewayId();
    const { id } = await prisma.organizationPayout.create({
      data: {
        organizationId: org.id,
        periodStart: new Date("2026-12-01T00:00:00Z"),
        periodEnd: new Date("2026-12-08T00:00:00Z"),
        amountPaise: BigInt(NET),
        grossRevenuePaise: BigInt(100_000),
        platformFeePaise: BigInt(20_000),
        netPayoutPaise: BigInt(NET),
        status: "PROCESSING",
        paymentGateway: "RAZORPAY",
        gatewayPayoutId: providerPayoutId,
        debitAccountHash: debitAccountFingerprint(),
      },
      select: { id: true },
    });
    return {
      id,
      providerPayoutId,
      status: async () =>
        (await prisma.organizationPayout.findUniqueOrThrow({ where: { id } }))
          .status,
    };
  },
};
type Payout = Awaited<ReturnType<(typeof RAILS)[keyof typeof RAILS]>>;

/** Stores and dispatches one RazorpayX payout event, as the webhook route does. */
async function deliver(
  event: string,
  payout: Payout,
  entity: Record<string, unknown> = {},
) {
  const eventId = `${event}:dbtier:${randomUUID()}`;
  const payload = {
    payout: {
      entity: {
        id: payout.providerPayoutId,
        currency: "INR",
        status: event.replace("payout.", ""),
        ...entity,
      },
    },
  };
  const { claim } = await logWebhookEvent(
    "RAZORPAY",
    eventId,
    event,
    payload as never,
  );
  await processRazorpayWebhookEvent(
    {
      entity: "event",
      account_id: "acc_dbtier",
      event,
      contains: ["payout"],
      created_at: Math.floor(Date.now() / 1000),
      payload,
    },
    event,
    eventId,
    claim,
  );
}

const feeJournals = (payout: Payout) =>
  journals({ payoutId: payout.id, kind: "GATEWAY_FEE" });

/** What the payout moved out of CASH in all, in paise. */
async function cashOutPaise(payout: Payout) {
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      transaction: { payoutId: payout.id },
      account: { kind: "CASH" },
    },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + (e.direction === "CREDIT" ? 1 : -1) * Number(e.amountPaise),
    0,
  );
}

describe.each(Object.entries(RAILS))("an %s payout", (_rail, seed) => {
  it("books the fee once, however often it is reported, and CASH falls by the payout and its fee", async () => {
    const payout = await seed();
    await deliver("payout.processed", payout, FEE);
    await deliver("payout.processed", payout, FEE);
    await deliver("payout.updated", payout, { ...FEE, status: "processed" });

    expect(await payout.status()).toBe("COMPLETED");
    expect(await feeJournals(payout)).toEqual([FEE_JOURNAL]);
    expect(await cashOutPaise(payout)).toBe(NET + FEE.fees);
  });

  it("gives the fee back with a payout the bank returns, once, and a late report does not book it again", async () => {
    const payout = await seed();
    await deliver("payout.processed", payout, FEE);
    await deliver("payout.reversed", payout, FEE);
    await deliver("payout.reversed", payout, FEE);
    await deliver("payout.processed", payout, FEE);

    expect(await payout.status()).toBe("REVERSED");
    expect((await feeJournals(payout)).sort()).toEqual(
      [FEE_JOURNAL, RETURN_JOURNAL].sort(),
    );
    expect(await cashOutPaise(payout)).toBe(0);
  });

  it("books nothing for a payout that never completed, or one with no fee", async () => {
    const failed = await seed();
    await deliver("payout.failed", failed, FEE);
    const free = await seed();
    await deliver("payout.processed", free, { fees: 0, tax: 0 });

    expect(await feeJournals(failed)).toEqual([]);
    expect(await feeJournals(free)).toEqual([]);
  });

  it("books nothing while it is being sent, and the first fee reported after it is paid stands", async () => {
    const payout = await seed();
    await deliver("payout.updated", payout, { ...FEE, status: "processing" });
    expect(await feeJournals(payout)).toEqual([]);

    await deliver("payout.processed", payout, FEE);
    await deliver("payout.updated", payout, {
      fees: 600,
      tax: 100,
      status: "processed",
    });
    expect(await feeJournals(payout)).toEqual([FEE_JOURNAL]);
  });

  it("books no fee that is first reported after the bank returned the payout: the money is already back", async () => {
    const payout = await seed();
    await deliver("payout.processed", payout);
    await deliver("payout.reversed", payout);
    await deliver("payout.processed", payout, FEE);

    expect(await payout.status()).toBe("REVERSED");
    expect(
      await prisma.ledgerTransaction.count({
        where: {
          idempotencyKey: {
            startsWith: "payoutfee",
            contains: payout.providerPayoutId,
          },
        },
      }),
    ).toBe(0);
  });

  it("the status job books a fee the completing report did not carry", async () => {
    const payout = await seed();
    await deliver("payout.processed", payout);
    expect(await feeJournals(payout)).toEqual([]);

    razorpayX.fetchPayout.mockImplementation(async (id: string) => ({
      id,
      status: "processed",
      amount: NET,
      currency: "INR",
      ...(id === payout.providerPayoutId ? FEE : {}),
    }));
    await reconcilePayoutStatus({ limit: 200 });
    await reconcilePayoutStatus({ limit: 200 });

    expect(await feeJournals(payout)).toEqual([FEE_JOURNAL]);
  });
});
