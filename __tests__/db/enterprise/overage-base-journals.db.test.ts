/**
 * A member's unpaid ₹600 on a ₹3,000 booking, on real Postgres: whoever owes it at
 * the moment, the books say so once, however often the charge fails and is tried
 * again, whether the session was booked at checkout or scheduled later.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.unmock("../../../lib/payments/operations/booking-refund");
const createOrder = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayOrder: (...a: unknown[]) => createOrder(...a),
  getRazorpayClient: () => null,
}));
const signedIn = vi.hoisted(() => ({ userId: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: signedIn.userId } } }),
}));

import { POST as payOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { openShortfallReceivablePaise } from "../../../lib/api/organizations/wallet";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  handleOverageMemberFailure,
  handleOverageMemberSuccess,
} from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  BASE,
  CARVED,
  SEAT,
  seedCarvedSeat,
  seedJournalledSeat,
  seedLaterCarvedSeat,
  type CarvedSeat,
} from "../booking/harness-overage";

runAsRegisteredPlatform();
beforeEach(() => {
  createOrder.mockReset().mockImplementation(async () => ({
    id: `order_dbtier_${randomUUID()}`,
    amount: BASE,
    currency: "INR",
  }));
});

const currentOrder = async (seat: CarvedSeat) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.sideId },
      select: { paymentIntent: true },
    })
  ).paymentIntent;
const fail = async (seat: CarvedSeat) =>
  handleOverageMemberFailure(await currentOrder(seat));
const payNow = async (seat: CarvedSeat) =>
  handleOverageMemberSuccess(
    await currentOrder(seat),
    BASE,
    `pay_${seat.sideId.replaceAll("-", "").slice(-14)}`,
  );
async function retry(seat: CarvedSeat) {
  signedIn.userId = seat.userId;
  const res = await payOverage(
    new NextRequest("http://x/api/overage/e/order", { method: "POST" }),
    { params: Promise.resolve({ overageEventId: seat.eventId }) },
  );
  expect(res.status).toBe(200);
}
const refundSeat = (seat: CarvedSeat, amountPaise: number) =>
  refundBookingPayment({
    paymentId: seat.parentId,
    amountPaise,
    reason: "the learner left",
  });
const chargeOf = async (seat: CarvedSeat) =>
  (
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: seat.eventId },
      select: { chargeStatus: true },
    })
  ).chargeStatus;

/** What each account carries for this booking and its member's charge; `org` is the organisation's side of it. */
async function booksOf(seat: CarvedSeat) {
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      transaction: {
        paymentId: {
          in: (
            await prisma.payment.findMany({
              where: {
                OR: [{ id: seat.parentId }, { parentPaymentId: seat.parentId }],
              },
              select: { id: true },
            })
          ).map((p) => p.id),
        },
      },
    },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const net = { org: 0, discount: 0, fee: 0 };
  for (const e of entries) {
    const signed = Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1);
    if (e.account.kind === "WALLET" || e.account.kind === "ORG_RECEIVABLE")
      net.org += signed;
    if (e.account.kind === "DISCOUNT") net.discount += signed;
    if (e.account.kind === "PLATFORM_FEE") net.fee += signed;
  }
  return net;
}

/** The checks that read the wallet and the member's charge, run to their end for this organisation. */
async function findingsOf({ orgId }: CarvedSeat) {
  const scope = { scope: `org:${orgId}`, organizationId: orgId };
  let report = await runReconcileLedgers(scope);
  while (report.summary.status === "RUNNING") {
    report = await runReconcileLedgers(scope);
  }
  // The seed writes no earnings rows, so only their comparison with the journal is left out.
  return report.findings
    .map((f) => f.kind)
    .filter((kind) => kind !== "EARNINGS_LEDGER_DRIFT");
}

const HELD = { org: CARVED, discount: BASE, fee: -SEAT };
const ON_ORG = { org: SEAT, discount: 0, fee: -SEAT };

describe.each([
  ["booked at checkout", seedJournalledSeat],
  ["scheduled after the booking was journalled", seedLaterCarvedSeat],
])("the session was %s", (_when, seed) => {
  it.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
    "the base is owed once through every failure and retry (%s)",
    async (rail) => {
      const seat = await seed(rail);
      expect(await booksOf(seat)).toEqual(HELD);
      for (let attempt = 0; attempt < 3; attempt++) {
        await fail(seat);
        expect(await chargeOf(seat)).toBe("FAILED");
        expect(await booksOf(seat)).toEqual(ON_ORG);
        await retry(seat);
        expect(await booksOf(seat)).toEqual(HELD);
      }
      await fail(seat);
      await payNow(seat);
      expect(await chargeOf(seat)).toBe("CHARGED");
      // The member's ₹600 repays what the platform put in for it.
      expect(await booksOf(seat)).toEqual({
        org: CARVED,
        discount: 0,
        fee: -SEAT,
      });
      expect(await findingsOf(seat)).toEqual([]);
    },
    60_000,
  );

  it.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
    "a refund of the whole booking leaves nothing behind (%s)",
    async (rail) => {
      const seat = await seed(rail);
      await fail(seat);
      await refundSeat(seat, SEAT / 3);
      expect((await booksOf(seat)).org).toBe(SEAT - SEAT / 3);
      await refundSeat(seat, SEAT - SEAT / 3);
      expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
    },
  );
});

it("a booking whose journal has not posted yet takes no line of its own: that journal counts the leg", async () => {
  const seat = await seedCarvedSeat("INVOICE_ACCRUAL");
  await fail(seat);
  await retry(seat);
  expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
});

it("the invoice asks for exactly what the books say is owed", async () => {
  const seat = await seedJournalledSeat("INVOICE_ACCRUAL");
  await prisma.organizationTaxInfo.create({
    data: { organizationId: seat.orgId, gstStateCode: "29" },
  });
  await fail(seat);
  const { totalPaise } = await rollupOrgInvoiceAccruals({
    organizationId: seat.orgId,
  });
  expect((await booksOf(seat)).org).toBe(totalPaise);
});

it("a wallet that ran short once and can pay the next time owes nothing twice", async () => {
  const seat = await seedJournalledSeat("WALLET");
  const setBalance = (paise: number) =>
    prisma.billingAccount.update({
      where: { id: seat.billingAccountId },
      data: { walletBalancePaise: paise },
    });
  const wallet = async () => ({
    balance: Number(
      (
        await prisma.billingAccount.findUniqueOrThrow({
          where: { id: seat.billingAccountId },
          select: { walletBalancePaise: true },
        })
      ).walletBalancePaise,
    ),
    shortfall: await openShortfallReceivablePaise(prisma, seat.orgId),
  });

  await setBalance(20_000);
  await fail(seat);
  expect(await wallet()).toEqual({ balance: 0, shortfall: 40_000 });
  await retry(seat);
  expect(await wallet()).toEqual({ balance: 20_000, shortfall: 0 });

  await setBalance(100_000);
  await fail(seat);
  expect(await wallet()).toEqual({ balance: 40_000, shortfall: 0 });
  await payNow(seat);
  expect(await wallet()).toEqual({ balance: 100_000, shortfall: 0 });
});
