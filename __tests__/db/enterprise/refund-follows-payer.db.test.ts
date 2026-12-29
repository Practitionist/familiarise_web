/**
 * One ₹3,000 booking with two payers, ₹2,400 the organisation's and ₹600 the
 * member's, on real Postgres: a bill or a refund follows only what each of them
 * still owes or paid, whether the refund came before the member's charge failed or
 * after the organisation was billed for it and the member then paid.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.unmock("../../../lib/payments/operations/booking-refund");
const createOrder = vi.hoisted(() => vi.fn());
const createRefund = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayOrder: (...a: unknown[]) => createOrder(...a),
  createRazorpayRefund: (...a: unknown[]) => createRefund(...a),
  getRazorpayClient: () => null,
}));
const signedIn = vi.hoisted(() => ({ userId: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: signedIn.userId } } }),
}));

import { POST as payOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { openShortfallReceivablePaise } from "../../../lib/api/organizations/wallet";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { recordBankTransferReceipt } from "../../../lib/payments/billing/org-invoice-settlement";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  driveRefundOwed,
  markerFromRow,
  REFUND_OWED_SELECT,
} from "../../../lib/payments/operations/refund-owed";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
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
  createRefund
    .mockReset()
    .mockImplementation(async (request: { amount: number }) => ({
      refundId: `rfnd_${randomUUID()}`,
      amount: request.amount,
      currency: "INR",
      status: "SUCCEEDED",
    }));
});

/** ₹2,400 journalled as the organisation's, on an account whose invoices can be issued. */
async function seedSeat(rail: "INVOICE_ACCRUAL" | "WALLET") {
  const seat = await seedJournalledSeat(rail);
  await prisma.organizationTaxInfo.create({
    data: {
      organizationId: seat.orgId,
      gstStateCode: "29",
      registeredAddressLine1: "Doddakannelli, Sarjapur Road",
      registeredCity: "Bengaluru",
      registeredPostalCode: "560035",
      registeredCountryCode: "IN",
    },
  });
  return seat;
}

const currentOrder = async (seat: CarvedSeat) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.sideId },
      select: { paymentIntent: true },
    })
  ).paymentIntent;
const fail = async (seat: CarvedSeat) =>
  handleOverageMemberFailure(await currentOrder(seat));
const pay = async (seat: CarvedSeat) =>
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
const refundPayment = (paymentId: string, amountPaise?: number) =>
  refundBookingPayment({ paymentId, amountPaise, reason: "the learner left" });
const refund = (seat: CarvedSeat, amountPaise?: number) =>
  refundPayment(seat.parentId, amountPaise);
const bill = (seat: CarvedSeat) =>
  rollupOrgInvoiceAccruals({ organizationId: seat.orgId });

/** What the refund doors quote from. */
async function refundable(seat: CarvedSeat) {
  const booking = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.parentId },
    select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
  });
  return refundableBalancePaise(booking.amountPaise, booking);
}

/** The books of this booking and its member's charge; `org` is what the organisation still bears. */
async function booksOf(seat: CarvedSeat) {
  const payments = await prisma.payment.findMany({
    where: { OR: [{ id: seat.parentId }, { parentPaymentId: seat.parentId }] },
    select: { id: true },
  });
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: { in: payments.map((p) => p.id) } } },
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
const borne = async (seat: CarvedSeat) => (await booksOf(seat)).org;

const notesOf = async (seat: CarvedSeat) =>
  (
    await prisma.creditNote.findMany({
      where: { organizationId: seat.orgId },
      orderBy: { createdAt: "asc" },
      select: { totalPaise: true },
    })
  ).map((n) => Number(n.totalPaise));

const wallet = async (seat: CarvedSeat) => ({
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

/** The reconciler's findings for this organisation; the seed writes no earnings rows, so their check is left out. */
async function findingsOf({ orgId }: CarvedSeat) {
  const scope = { scope: `org:${orgId}`, organizationId: orgId };
  let report = await runReconcileLedgers(scope);
  while (report.summary.status === "RUNNING") {
    report = await runReconcileLedgers(scope);
  }
  return report.findings
    .map((f) => f.kind)
    .filter((kind) => kind !== "EARNINGS_LEDGER_DRIFT");
}

describe("the booking is refunded before any invoice, then the member's charge fails", () => {
  it.each([
    ["nothing", 0, SEAT],
    ["half", CARVED / 2, SEAT / 2],
    ["everything", CARVED, null],
  ])(
    "%s refunded: the organisation is billed what is left of both parts",
    async (_label, refunded, billed) => {
      const seat = await seedSeat("INVOICE_ACCRUAL");
      if (refunded > 0) await refund(seat, refunded);
      await fail(seat);

      expect(await borne(seat)).toBe(billed ?? 0);
      const invoice = await bill(seat);
      expect(invoice.invoiceId === null ? null : invoice.totalPaise).toBe(
        billed,
      );
      expect(await findingsOf(seat)).toEqual([]);
    },
  );

  it("a retry or a late payment takes off exactly what went back, however often", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await refund(seat, CARVED / 2);
    for (let attempt = 0; attempt < 2; attempt++) {
      await fail(seat);
      expect(await borne(seat)).toBe(SEAT / 2);
      await retry(seat);
      expect(await borne(seat)).toBe(CARVED / 2);
    }
    await fail(seat);
    await pay(seat);
    expect(await borne(seat)).toBe(CARVED / 2);
    expect(await bill(seat)).toMatchObject({ totalPaise: CARVED / 2 });
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("billed and then paid late, only its half comes back as a credit", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await refund(seat, CARVED / 2);
    await fail(seat);
    expect(await bill(seat)).toMatchObject({ totalPaise: SEAT / 2 });
    await pay(seat);
    expect(await notesOf(seat)).toEqual([BASE / 2]);
    expect(await borne(seat)).toBe(CARVED / 2);
  });

  it("a later refund of the rest leaves nothing to bill", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await refund(seat, CARVED / 2);
    await fail(seat);
    await refund(seat);
    expect((await bill(seat)).invoiceId).toBeNull();
    expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
  });

  it("a refund made while the base was back is counted once when the charge fails again", async () => {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await fail(seat);
    // Half of the whole ₹3,000, so half of the base is refunded with it.
    await refund(seat, SEAT / 2);
    await retry(seat);
    await fail(seat);
    expect(await borne(seat)).toBe(SEAT / 2);
    // Half of what is left of the booking's own ₹900 once more.
    await refund(seat, 45_000);
    expect(await borne(seat)).toBe(45_000 + BASE / 2);
  });

  it.each(["INVOICE_ACCRUAL", "WALLET"] as const)(
    "a session scheduled after the refund is owed whole when its charge fails (%s)",
    async (rail) => {
      const seat = await seedLaterCarvedSeat(rail, (parentId) =>
        refundPayment(parentId, SEAT / 2),
      );
      expect(await borne(seat)).toBe(SEAT / 2 - BASE);
      await fail(seat);
      expect(await borne(seat)).toBe(SEAT / 2);
      await retry(seat);
      expect(await borne(seat)).toBe(SEAT / 2 - BASE);
    },
  );

  it("the wallet is charged what is left of the base, and gets exactly that back", async () => {
    const seat = await seedSeat("WALLET");
    await refund(seat, CARVED / 2);
    const { balance } = await wallet(seat);
    for (let attempt = 0; attempt < 2; attempt++) {
      await fail(seat);
      expect(await wallet(seat)).toEqual({
        balance: balance - BASE / 2,
        shortfall: 0,
      });
      await retry(seat);
      expect(await wallet(seat)).toEqual({ balance, shortfall: 0 });
    }
    await fail(seat);
    await pay(seat);
    expect(await wallet(seat)).toEqual({ balance, shortfall: 0 });
    expect(await borne(seat)).toBe(CARVED / 2);
    expect(await findingsOf(seat)).toEqual([]);
  });

  it("a wallet short of that part owes only the rest of it", async () => {
    const seat = await seedSeat("WALLET");
    await refund(seat, CARVED / 2);
    await prisma.billingAccount.update({
      where: { id: seat.billingAccountId },
      data: { walletBalancePaise: 10_000 },
    });
    await fail(seat);
    expect(await wallet(seat)).toEqual({ balance: 0, shortfall: 20_000 });
    await pay(seat);
    expect(await wallet(seat)).toEqual({ balance: 10_000, shortfall: 0 });
  });

  it("a wallet booking refunded in full is charged nothing", async () => {
    const seat = await seedSeat("WALLET");
    await refund(seat, CARVED);
    const before = await wallet(seat);
    await fail(seat);
    expect(await wallet(seat)).toEqual(before);
    expect(await borne(seat)).toBe(0);
  });
});

describe("the organisation was billed ₹3,000 and the member then paid the ₹600", () => {
  async function creditedSeat(invoice: "unpaid" | "paid") {
    const seat = await seedSeat("INVOICE_ACCRUAL");
    await fail(seat);
    const { invoiceId, totalPaise } = await bill(seat);
    expect(totalPaise).toBe(SEAT);
    if (invoice === "paid") {
      await prisma.$transaction((tx) =>
        recordBankTransferReceipt(tx, {
          organizationId: seat.orgId,
          invoiceId: invoiceId!,
          utr: `UTR${randomUUID().slice(0, 12)}`,
          amountPaise: SEAT,
          receivedOn: new Date(),
          recordedById: seat.userId,
          actorOrgMembershipId: "__admin_stub_ops",
        }),
      );
    }
    await pay(seat);
    expect(await notesOf(seat)).toEqual([BASE]);
    return seat;
  }

  describe.each(["unpaid", "paid"] as const)("the invoice is %s", (invoice) => {
    it("a full refund gives the organisation its ₹2,400 and the member the ₹600", async () => {
      const seat = await creditedSeat(invoice);
      expect(await refundable(seat)).toBe(CARVED);
      const { amountRefundedPaise } = await refund(seat);

      expect(amountRefundedPaise).toBe(CARVED);
      expect(await notesOf(seat)).toEqual([BASE, CARVED]);
      const owed = markerFromRow(
        await prisma.payment.findUniqueOrThrow({
          where: { id: seat.sideId },
          select: REFUND_OWED_SELECT,
        }),
      );
      expect(await driveRefundOwed(owed!)).toMatchObject({
        kind: "refunded",
        refund: { amountRefundedPaise: BASE },
      });
      expect(await booksOf(seat)).toEqual({ org: 0, discount: 0, fee: 0 });
      expect(await findingsOf(seat)).toEqual([]);
    });

    it("half the booking gives back half of its ₹2,400, and the rest later", async () => {
      const seat = await creditedSeat(invoice);
      await refund(seat, (await refundable(seat)) / 2);
      expect(await notesOf(seat)).toEqual([BASE, CARVED / 2]);
      expect(await borne(seat)).toBe(CARVED / 2);
      await refund(seat);
      expect(await notesOf(seat)).toEqual([BASE, CARVED / 2, CARVED / 2]);
      expect(await borne(seat)).toBe(0);
    });

    it("the whole ₹3,000 cannot be refunded to it", async () => {
      const seat = await creditedSeat(invoice);
      await expect(refund(seat, SEAT)).rejects.toMatchObject({
        code: "AMOUNT_EXCEEDS_REFUNDABLE",
      });
    });
  });
});
