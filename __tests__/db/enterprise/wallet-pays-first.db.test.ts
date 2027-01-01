/**
 * The wallet pays a lost top-up first, on Postgres: the loss comes out of the whole balance except credit we granted,
 * only the rest is owed, and new bookings on the organisation's money wait while it owes any, or while the bank has
 * not said how much it took. Every figure is read back from the wallet, the journal and the gate checkout asks.
 */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { gatewayId } from "../booking/harness-webhook";

const gateway = vi.hoisted(() => ({
  list: vi.fn(async () => [] as unknown[]),
  create: vi.fn(),
}));
vi.mock("next/server", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).afterCollectorMock(),
);
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(
    await vi.importActual<typeof import("../booking/harness-webhook")>(
      "../booking/harness-webhook",
    )
  ).razorpayClientMock(),
  listRazorpayRefunds: gateway.list,
  createRazorpayRefund: gateway.create,
}));

import { adjustWallet } from "../../../lib/api/organizations/wallet";
import {
  bookTopUpRefund,
  refundRemainingWalletBalance,
} from "../../../lib/payments/operations/wallet-refund";
import prisma from "../../../lib/prisma";
import { recordDisputeDeductionTx } from "../../../app/api/webhooks/utils";
import {
  bellsOf,
  bookingAllowed,
  creditedTopUp,
  expectWalletAgrees,
  linesOf,
  opened,
  paidInvoice,
  RUPEE,
  seedOrg,
  spend,
  verdict,
  walletOf,
  type Org,
} from "./harness-receipt-disputes";

const grant = (org: Org, rupees: number) =>
  prisma.$transaction((tx) =>
    adjustWallet(tx, {
      billingAccountId: org.billingAccountId,
      amountPaise: rupees * RUPEE,
      idempotencyKey: randomUUID(),
      description: "Goodwill",
    }),
  );

const refundOf = (
  org: Org,
  paid: { key: string },
  toppedUp: number,
  rupees: number,
) => {
  const refundId = gatewayId("rfnd");
  return prisma.$transaction((tx) =>
    bookTopUpRefund(tx, {
      topUp: {
        billingAccountId: org.billingAccountId,
        amountPaise: toppedUp * RUPEE,
        clientIdempotencyKey: paid.key,
      },
      refundId,
      amountPaise: rupees * RUPEE,
    }),
  );
};

it("takes a spent top-up out of another top-up's money: nothing is owed and nothing pauses", async () => {
  const org = await seedOrg("WALLET");
  const spent = await creditedTopUp(org, 10_000);
  await spend(org, 10_000);
  await creditedTopUp(org, 10_000);

  const { disputeId } = await opened(spent.gatewayPaymentId, 10_000);
  await expect(spend(org, 1)).rejects.toThrow();
  expect(await bookingAllowed(org)).toBe(true);
  await verdict(disputeId, "lost", 10_000 * RUPEE);

  expect(await linesOf(`chargeback:${disputeId}`)).toEqual({
    "DEBIT WALLET": 10_000 * RUPEE,
    "CREDIT GATEWAY_CLEARING": 10_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(0);
  expect(await bookingAllowed(org)).toBe(true);
  await expectWalletAgrees(org);
});

it("leaves the credit we granted: it is never held and never pays a loss", async () => {
  const org = await seedOrg("WALLET");
  const spent = await creditedTopUp(org, 10_000);
  await grant(org, 3_000);
  await spend(org, 6_000);

  const { disputeId } = await opened(spent.gatewayPaymentId, 10_000);
  await expect(spend(org, 3_001)).rejects.toThrow();
  await verdict(disputeId, "lost", 10_000 * RUPEE);

  expect(await linesOf(`chargeback:${disputeId}`)).toMatchObject({
    "DEBIT WALLET": 4_000 * RUPEE,
    "DEBIT ORG_RECEIVABLE": 6_000 * RUPEE,
  });
  expect(await walletOf(org)).toBe(3_000 * RUPEE);
  expect(await bookingAllowed(org)).toBe(false);
  await expectWalletAgrees(org);
});

it("holds for two open disputes together no more than the wallet has, and a loss may use what the other held", async () => {
  const org = await seedOrg("WALLET");
  const first = await creditedTopUp(org, 1_000);
  const second = await creditedTopUp(org, 1_000);
  await spend(org, 500);
  await opened(first.gatewayPaymentId, 1_000);
  await expect(spend(org, 501)).rejects.toThrow();
  const { disputeId } = await opened(second.gatewayPaymentId, 1_000);
  await expect(spend(org, 1)).rejects.toThrow();

  await verdict(disputeId, "lost", 1_000 * RUPEE);

  expect(await walletOf(org)).toBe(500 * RUPEE);
  expect(await bookingAllowed(org)).toBe(true);
  await expect(spend(org, 1)).rejects.toThrow();
});

it("brings the debt and the pause back when the top-up that paid them is refunded", async () => {
  const org = await seedOrg("WALLET");
  const spent = await creditedTopUp(org, 10_000);
  await spend(org, 10_000);
  const { disputeId } = await opened(spent.gatewayPaymentId, 10_000);
  await verdict(disputeId, "lost", 10_000 * RUPEE);
  expect(await bookingAllowed(org)).toBe(false);
  const repaid = await creditedTopUp(org, 12_000);
  expect(await bookingAllowed(org)).toBe(true);

  await refundOf(org, repaid, 12_000, 12_000);

  expect(await walletOf(org)).toBe(0);
  expect(await bookingAllowed(org)).toBe(false);
  await creditedTopUp(org, 10_000);
  expect(await bookingAllowed(org)).toBe(true);
  expect(await walletOf(org)).toBe(0);
  await expectWalletAgrees(org);
});

it("never pauses for a shortfall no dispute caused", async () => {
  const org = await seedOrg("WALLET");
  const lost = await creditedTopUp(org, 1_000);
  await spend(org, 1_000);
  await opened(lost.gatewayPaymentId, 1_000, {
    status: "lost",
    deducted: 1_000 * RUPEE,
  });
  await creditedTopUp(org, 1_000);
  const later = await creditedTopUp(org, 2_000);
  await spend(org, 2_000);
  await refundOf(org, later, 2_000, 2_000);
  expect(await bookingAllowed(org)).toBe(true);
});

it.each(["WALLET", "INVOICE"] as const)(
  "pauses from the moment a %s dispute is decided with no figure, and starts again by itself when the bank took nothing",
  async (rail) => {
    const { org, gatewayPaymentId } =
      rail === "INVOICE"
        ? await paidInvoice(20_000)
        : await (async () => {
            const wallet = await seedOrg("WALLET");
            return {
              org: wallet,
              ...(await creditedTopUp(wallet, 20_000)),
            };
          })();
    const { disputeId } = await opened(gatewayPaymentId, 20_000);
    expect(await bookingAllowed(org)).toBe(true);

    await verdict(disputeId, "closed", null);

    expect(await bookingAllowed(org)).toBe(false);
    expect((await bellsOf(org)).join("\n")).toContain(
      "hasn’t told us yet how much money it took back",
    );
    const { id } = await prisma.dispute.findUniqueOrThrow({
      where: { disputeId },
      select: { id: true },
    });
    await prisma.$transaction((tx) => recordDisputeDeductionTx(tx, id, 0));
    expect(await bookingAllowed(org)).toBe(true);
  },
);

it("still returns what a partly lost top-up has left to the card, and never while its dispute is open", async () => {
  const org = await seedOrg("WALLET");
  const paid = await creditedTopUp(org, 5_000);
  const { disputeId } = await opened(paid.gatewayPaymentId, 1_000);
  gateway.create.mockImplementation(async ({ amount }: { amount: number }) => ({
    refundId: gatewayId("rfnd"),
    amount,
    status: "SUCCEEDED",
  }));
  const run = () =>
    refundRemainingWalletBalance({
      billingAccountId: org.billingAccountId,
      reason: "Account closed",
    });

  expect((await run()).refunds).toEqual([]);
  await verdict(disputeId, "lost", 1_000 * RUPEE);
  expect(await walletOf(org)).toBe(4_000 * RUPEE);

  expect((await run()).refunds).toMatchObject([
    { topUpId: paid.id, amountPaise: 4_000 * RUPEE },
  ]);
  expect(await walletOf(org)).toBe(0);
  await expectWalletAgrees(org);
});
