/** A member's charge on a carved seat, through the gateway's own handlers and the doors around it, and what the books say of it. */
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { NextRequest } from "next/server";

import { payer } from "./harness-overage-door";
import { POST as payOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import { applyRefundCascade } from "../../../lib/payments/operations/refund";
import {
  handleOverageMemberFailure,
  handleOverageMemberSuccess,
} from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import { runReconcileLedgers } from "../../../scripts/reconcile/reconcile-ledgers";
import type { CarvedSeat } from "../booking/harness-overage";

const currentOrder = async (seat: Pick<CarvedSeat, "sideId">) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id: seat.sideId },
      select: { paymentIntent: true },
    })
  ).paymentIntent;

/** The gateway says the current order failed. */
export const fail = async (seat: Pick<CarvedSeat, "sideId">) =>
  handleOverageMemberFailure(await currentOrder(seat));

/** The member pays what the current order asks, or `chargedPaise`, once however often it is told. */
export async function pay(
  { sideId }: Pick<CarvedSeat, "sideId">,
  chargedPaise?: number,
) {
  const { paymentIntent, amountPaise } = await prisma.payment.findUniqueOrThrow(
    {
      where: { id: sideId },
      select: { paymentIntent: true, amountPaise: true },
    },
  );
  return handleOverageMemberSuccess(
    paymentIntent,
    chargedPaise ?? amountPaise,
    `pay_${sideId.replaceAll("-", "").slice(-14)}`,
  );
}

/** The member tries again from the charge page, which opens a new order. */
export async function retry(seat: Pick<CarvedSeat, "userId" | "eventId">) {
  payer.userId = seat.userId;
  const res = await payOverage(
    new NextRequest("http://x/api/overage/e/order", { method: "POST" }),
    { params: Promise.resolve({ overageEventId: seat.eventId }) },
  );
  expect(res.status).toBe(200);
}

type Booking = Pick<CarvedSeat, "parentId">;
type Payer = Pick<CarvedSeat, "orgId">;

/** The learner leaves: the booking goes back, in full or by `amountPaise`. */
export const refund = (
  { parentId }: Booking,
  amountPaise?: number,
  purpose?: "GOODWILL",
) =>
  refundBookingPayment({
    paymentId: parentId,
    amountPaise,
    purpose,
    reason: purpose ? "to say sorry" : "the learner left",
  });

/** A refund of the booking that has started; the function it answers settles it, once however often it is told. */
export async function startedRefund(
  { parentId }: Booking,
  amountPaise: number,
) {
  const { id: refundId } = await prisma.refund.create({
    data: {
      paymentId: parentId,
      amountPaise,
      refundId: `internal_${randomUUID()}`,
      status: "PENDING",
      paymentGateway: "RAZORPAY",
    },
    select: { id: true },
  });
  return () =>
    prisma.$transaction(async (tx) => {
      await tx.refund.updateMany({
        where: { id: refundId, status: "PENDING" },
        data: { status: "SUCCEEDED" },
      });
      await applyRefundCascade(tx, {
        paymentId: parentId,
        refundId,
        amountPaise,
        reason: "the learner left",
      });
    });
}

/** The organisation's next invoice. */
export const bill = ({ orgId }: Payer) =>
  rollupOrgInvoiceAccruals({ organizationId: orgId });

/** The organisation's GST state and, unless its invoices must stay drafts, its registered address. */
export const addressedOrg = ({ orgId }: Payer, issues = true) =>
  prisma.organizationTaxInfo.create({
    data: {
      organizationId: orgId,
      gstStateCode: "29",
      ...(issues && {
        registeredAddressLine1: "Doddakannelli, Sarjapur Road",
        registeredCity: "Bengaluru",
        registeredPostalCode: "560035",
        registeredCountryCode: "IN",
      }),
    },
  });

/** The credit notes of one invoice, oldest first. */
export const notesOn = async (invoiceId: string) =>
  (
    await prisma.creditNote.findMany({
      where: { invoiceId },
      orderBy: { createdAt: "asc" },
      select: {
        totalPaise: true,
        igstPaise: true,
        cgstPaise: true,
        sgstPaise: true,
        isCommercial: true,
        reason: true,
      },
    })
  ).map((note) => ({
    totalPaise: Number(note.totalPaise),
    gstPaise:
      Number(note.igstPaise) + Number(note.cgstPaise) + Number(note.sgstPaise),
    isCommercial: note.isCommercial,
    reason: note.reason,
  }));
export const amountsOn = async (invoiceId: string) =>
  (await notesOn(invoiceId)).map((n) => n.totalPaise);

/** What the daily money check finds for this organisation now: one scope answers the same day's first report again. */
export async function checkOf({ orgId }: Payer) {
  const scope = {
    scope: `org:${orgId}:${randomUUID()}`,
    organizationId: orgId,
  };
  let report = await runReconcileLedgers(scope);
  while (report.summary.status === "RUNNING") {
    report = await runReconcileLedgers(scope);
  }
  return report.findings;
}

/** The kinds of its findings. */
export const allFindingsOf = async (payer: Payer) =>
  (await checkOf(payer)).map((f) => f.kind);

/** The same for a seeded seat, whose seed writes no earnings rows, so their check is left out. */
export const findingsOf = async (payer: Payer) =>
  (await allFindingsOf(payer)).filter(
    (kind) => kind !== "EARNINGS_LEDGER_DRIFT",
  );

/** The books of this booking and its member's charge; `org` is what the organisation still bears. */
export async function booksOf(seat: Booking) {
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
