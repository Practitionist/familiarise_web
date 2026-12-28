/**
 * A member's late overage payment that arrives after the booking's own refunds, on
 * real Postgres. While the refunds leave room, the base is taken off the booking
 * again; once they do not, the member gets the whole payment back and the booking
 * stays exactly as it was, on every way an organisation pays.
 */
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.unmock("../../../lib/payments/operations/booking-refund");
const createRefund = vi.hoisted(() => vi.fn());
const createOrder = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayRefund: (...a: unknown[]) => createRefund(...a),
  createRazorpayOrder: (...a: unknown[]) => createOrder(...a),
  getRazorpayClient: () => null,
}));
const signedIn = vi.hoisted(() => ({ userId: "" }));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: { user: { id: signedIn.userId } },
  }),
}));
vi.mock("../../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/cron/with-cron-lock")>(
    "../../../lib/cron/with-cron-lock",
  )),
  withCronLock: (
    await vi.importActual<typeof import("../../fixtures/lock-mocks")>(
      "../../fixtures/lock-mocks",
    )
  ).runWithLease,
}));

import { NextRequest } from "next/server";
import { POST as payOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { recordOverageAtCheckout } from "../../../lib/payments/billing/overage-settlement";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  handleOverageMemberFailure,
  handleOverageMemberSuccess,
} from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import type { Tx } from "../../../lib/prisma";
import { retryAutoRefunds } from "../../../scripts/payments/retry-auto-refunds";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { gate, seedLearner, untilLockWaiter } from "../booking/harness";
import {
  seedInvoicedMember,
  seedWalletMember,
} from "../booking/harness-overage";

runAsRegisteredPlatform();

const SEAT = 300_000;
const CARVED = 240_000;
const BASE = 60_000;

/** How the organisation pays, and where its booking stands when the member's payment arrives. */
type Rail = "wallet" | "accrual" | "draft" | "issued";
const RAILS: Rail[] = ["wallet", "accrual", "draft", "issued"];

beforeEach(() => {
  createOrder.mockReset();
  createRefund
    .mockReset()
    .mockImplementation(async (request: { amount: number }) => ({
      refundId: `rfnd_${randomUUID()}`,
      amount: request.amount,
      currency: "INR",
      status: "SUCCEEDED",
    }));
});

/** A ₹3,000 seat carved to ₹2,400 whose member owes ₹600, before that charge fails. */
async function seedCarvedSeat(rail: Rail) {
  const { userId } = await seedLearner();
  const { orgId, billingAccountId } =
    rail === "wallet"
      ? await seedWalletMember(userId, 1_000_000)
      : await seedInvoicedMember(userId);
  const { id: programAssignmentId } =
    await prisma.programAssignment.findFirstOrThrow({
      where: { program: { contract: { organizationId: orgId } } },
      select: { id: true },
    });
  const parent = await prisma.payment.create({
    data: {
      amountPaise: CARVED,
      originalAmountPaise: SEAT,
      paymentMethod: "NONE",
      paymentIntent: `org_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId: orgId,
      billingAccountId,
      legs: {
        create: {
          source: rail === "wallet" ? "WALLET" : "INVOICE_ACCRUAL",
          amountPaise: CARVED,
        },
      },
    },
    select: { id: true },
  });
  const side = await prisma.payment.create({
    data: {
      amountPaise: BASE,
      originalAmountPaise: BASE,
      paymentMethod: "CARD",
      paymentIntent: `order_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "PENDING",
      userId,
      organizationId: orgId,
      parentPaymentId: parent.id,
      legs: { create: { source: "CARD", amountPaise: BASE } },
    },
    select: { id: true, paymentIntent: true },
  });
  const event = await prisma.overageEvent.create({
    data: {
      programAssignment: { connect: { id: programAssignmentId } },
      bookingUtilization: {
        create: {
          programAssignmentId,
          paymentId: parent.id,
          priceAtBookingPaise: SEAT,
          wasOverage: true,
        },
      },
      overageBehavior: "CHARGE_MEMBER",
      basePaise: BASE,
      marginalPaise: BASE,
      payment: { connect: { id: side.id } },
    },
    select: { id: true },
  });
  return {
    userId,
    orgId,
    billingAccountId,
    parentId: parent.id,
    sideId: side.id,
    sideOrder: side.paymentIntent,
    eventId: event.id,
  };
}
type Seat = Awaited<ReturnType<typeof seedCarvedSeat>>;

/** The monthly run bills the restored seat at ₹3,000; without a registered address it stays a draft. */
async function invoiceSeat(seat: Seat, status: "DRAFT" | "ISSUED") {
  await prisma.organizationTaxInfo.create({
    data: {
      organizationId: seat.orgId,
      gstStateCode: "29",
      ...(status === "ISSUED"
        ? {
            registeredAddressLine1: "Doddakannelli, Sarjapur Road",
            registeredCity: "Bengaluru",
            registeredPostalCode: "560035",
            registeredCountryCode: "IN",
          }
        : {}),
    },
  });
  const billed = await rollupOrgInvoiceAccruals({
    organizationId: seat.orgId,
  });
  expect(billed).toMatchObject({
    totalPaise: SEAT,
    billedPaymentCount: 1,
    heldForAddress: status === "DRAFT",
  });
}

/** The member's charge fails, so the base goes back to the organisation, billed on `rail`. */
async function restoredSeat(rail: Rail): Promise<Seat> {
  const seat = await seedCarvedSeat(rail);
  await handleOverageMemberFailure(seat.sideOrder);
  if (rail === "draft") await invoiceSeat(seat, "DRAFT");
  if (rail === "issued") await invoiceSeat(seat, "ISSUED");
  expect((await bookingOf(seat)).amountPaise).toBe(SEAT);
  return seat;
}

const refundSeat = (seat: Seat, amountPaise: number) =>
  refundBookingPayment({
    paymentId: seat.parentId,
    amountPaise,
    reason: "the learner left",
  });

/** Everything the late payment must leave alone once it is refused. */
async function bookingOf(seat: Seat) {
  const parent = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.parentId },
    select: { amountPaise: true, billableToOrgInvoiceId: true },
  });
  const legs = await prisma.paymentLeg.findMany({
    where: { paymentId: seat.parentId },
    orderBy: { source: "asc" },
    select: { source: true, amountPaise: true },
  });
  const refunds = await prisma.refund.findMany({
    where: { paymentId: seat.parentId },
    select: { amountPaise: true, status: true },
  });
  const wallet = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: seat.billingAccountId },
    select: { walletBalancePaise: true },
  });
  const journals = await prisma.ledgerTransaction.findMany({
    where: {
      OR: [
        { paymentId: seat.parentId },
        { entries: { some: { account: { organizationId: seat.orgId } } } },
      ],
    },
    orderBy: { idempotencyKey: "asc" },
    select: { idempotencyKey: true },
  });
  const notes = await prisma.creditNote.findMany({
    where: { invoice: { organizationId: seat.orgId } },
    select: { totalPaise: true, overageEventId: true },
  });
  return {
    amountPaise: Number(parent.amountPaise),
    invoiceId: parent.billableToOrgInvoiceId,
    legs: legs.map((l) => [l.source, Number(l.amountPaise)]),
    refunds: refunds.map((r) => [Number(r.amountPaise), r.status]),
    walletPaise: Number(wallet.walletBalancePaise ?? 0),
    journals: journals.map((j) => j.idempotencyKey),
    notes: notes.map((n) => [Number(n.totalPaise), n.overageEventId]),
  };
}

const captureOf = (seat: Seat) =>
  `pay_${seat.sideId.replaceAll("-", "").slice(-14)}`;

const latePayment = (seat: Seat) =>
  handleOverageMemberSuccess(seat.sideOrder, BASE, captureOf(seat));

const eventStatus = async (seat: Seat) =>
  (
    await prisma.overageEvent.findUniqueOrThrow({
      where: { id: seat.eventId },
      select: { chargeStatus: true },
    })
  ).chargeStatus;

const returnedToMember = async (seat: Seat) =>
  (
    await prisma.refund.findMany({
      where: { paymentId: seat.sideId, status: { not: "FAILED" } },
      select: { amountPaise: true },
    })
  ).map((r) => Number(r.amountPaise));

/** What the platform still holds for the member's payment once it is settled or returned. */
async function sideJournals(seat: Seat) {
  const entries = await prisma.ledgerEntry.findMany({
    where: { transaction: { paymentId: seat.sideId } },
    select: {
      direction: true,
      amountPaise: true,
      account: { select: { kind: true } },
    },
  });
  const net: Record<string, number> = {};
  for (const e of entries) {
    const signed = Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1);
    net[e.account.kind] = (net[e.account.kind] ?? 0) + signed;
  }
  return net;
}

/** The late payment went back whole and once, and the booking did not move. */
async function expectReturned(
  seat: Seat,
  before: Awaited<ReturnType<typeof bookingOf>>,
) {
  expect(await returnedToMember(seat)).toEqual([BASE]);
  expect(await bookingOf(seat)).toEqual(before);
  expect(await eventStatus(seat)).toBe("REVERSED");
  // Parked and returned: nothing stays on the clearing or the parked account.
  expect(
    Object.values(await sideJournals(seat)).every((paise) => paise === 0),
  ).toBe(true);
}

describe("₹600 paid late on a ₹3,000 seat with ₹2,800 refunded", () => {
  it.each(RAILS)(
    "goes back in full, once, and leaves the booking as it was (%s)",
    async (rail) => {
      const seat = await restoredSeat(rail);
      await refundSeat(seat, 280_000);
      const before = await bookingOf(seat);

      await latePayment(seat);
      await expectReturned(seat, before);

      // The webhook again, then the sweep that owns a refund that did not go out.
      await latePayment(seat);
      await prisma.$executeRaw`UPDATE "Payment" SET "updatedAt" = now() - interval '1 hour' WHERE id = ${seat.sideId}::uuid`;
      await retryAutoRefunds({ limit: 1_000 });
      await expectReturned(seat, before);
      expect(createRefund).toHaveBeenCalledTimes(1);
      // Sent to the very capture that paid it, not to whatever its order holds.
      expect(createRefund.mock.calls[0][0]).toMatchObject({
        paymentIntentId: seat.sideOrder,
        capturedPaymentId: captureOf(seat),
        amount: BASE,
      });
    },
  );

  it("is owed until the gateway takes the refund", async () => {
    const seat = await restoredSeat("accrual");
    await refundSeat(seat, 280_000);
    const before = await bookingOf(seat);
    createRefund.mockRejectedValueOnce({
      statusCode: 400,
      error: { code: "BAD_REQUEST_ERROR", description: "refused" },
    });

    await latePayment(seat);
    expect(
      (
        await prisma.payment.findUniqueOrThrow({
          where: { id: seat.sideId },
          select: { description: true },
        })
      ).description,
    ).toMatch(/^Auto-refund pending:/);
    expect(await bookingOf(seat)).toEqual(before);
  });

  it.each(RAILS)(
    "cannot be retried: the member is told before a charge is made (%s)",
    async (rail) => {
      const seat = await restoredSeat(rail);
      await refundSeat(seat, 280_000);
      const before = await bookingOf(seat);
      signedIn.userId = seat.userId;

      const res = await payOverage(
        new NextRequest("http://x/api/overage/e/order", { method: "POST" }),
        { params: Promise.resolve({ overageEventId: seat.eventId }) },
      );

      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(
        "You don’t need to pay this. Most of this booking was already refunded.",
      );
      expect(createOrder).not.toHaveBeenCalled();
      expect(await eventStatus(seat)).toBe("FAILED");
      expect(await bookingOf(seat)).toEqual(before);
    },
  );
});

describe("₹600 paid late while the refunds still leave room for it", () => {
  // At exactly ₹2,400 the refunds fill the carved seat and do not exceed it.
  it.each([0, 100_000, CARVED])(
    "is kept, and the seat is carved to ₹2,400 again (%i paise refunded)",
    async (refunded) => {
      for (const rail of ["wallet", "accrual"] as const) {
        const seat = await restoredSeat(rail);
        if (refunded > 0) await refundSeat(seat, refunded);

        await latePayment(seat);

        expect(await returnedToMember(seat)).toEqual([]);
        expect(await eventStatus(seat)).toBe("CHARGED");
        expect((await bookingOf(seat)).amountPaise).toBe(CARVED);
      }
    },
  );

  it("counts a refund that failed as money still held", async () => {
    const seat = await restoredSeat("accrual");
    await prisma.refund.create({
      data: {
        paymentId: seat.parentId,
        amountPaise: 280_000,
        refundId: `internal_${randomUUID()}`,
        status: "FAILED",
        paymentGateway: "RAZORPAY",
      },
    });
    await latePayment(seat);
    expect(await eventStatus(seat)).toBe("CHARGED");
  });

  it("counts a lost chargeback as money gone", async () => {
    const seat = await restoredSeat("accrual");
    await prisma.dispute.create({
      data: {
        paymentId: seat.parentId,
        amountPaise: 280_000,
        status: "LOST",
        reason: "fraud",
        disputeId: `disp_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    const before = await bookingOf(seat);
    await latePayment(seat);
    await expectReturned(seat, before);
  });
});

describe("the refund and the late payment at the same moment", () => {
  it.each(["wallet", "accrual"] as const)(
    "the refund commits first: the payment goes back (%s)",
    async (rail) => {
      const seat = await restoredSeat(rail);
      const parked = gate();
      // The refund has written its row and waits to commit, holding the booking's row.
      const refund = prisma.$transaction(
        async (tx: Tx) => {
          await tx.refund.create({
            data: {
              paymentId: seat.parentId,
              amountPaise: 280_000,
              refundId: `internal_${randomUUID()}`,
              status: "SUCCEEDED",
              paymentGateway: "RAZORPAY",
            },
          });
          await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
          await parked.park();
        },
        { timeout: 20_000 },
      );
      await parked.arrived;
      const payment = latePayment(seat);
      await untilLockWaiter();
      parked.open();
      await Promise.all([refund, payment]);

      expect(await returnedToMember(seat)).toEqual([BASE]);
      expect((await bookingOf(seat)).amountPaise).toBe(SEAT);
      expect(await eventStatus(seat)).toBe("REVERSED");
    },
  );

  it.each(["wallet", "accrual"] as const)(
    "the payment commits first: the refund is refused (%s)",
    async (rail) => {
      const seat = await restoredSeat(rail);
      const parked = gate();
      // Holds the booking's leg, so the payment stops with the booking's own row in its hands.
      const holder = prisma.$transaction(
        async (tx: Tx) => {
          await tx.$queryRaw`SELECT 1 FROM "PaymentLeg" WHERE "paymentId" = ${seat.parentId}::uuid FOR UPDATE`;
          await parked.park();
        },
        { timeout: 20_000 },
      );
      await parked.arrived;
      const payment = latePayment(seat);
      await untilLockWaiter();
      const refund = refundSeat(seat, 280_000).then(
        () => "refunded",
        () => "refused",
      );
      await untilLockWaiter(5_000, 2);
      parked.open();
      await Promise.all([holder, payment]);

      expect(await refund).toBe("refused");
      expect(await returnedToMember(seat)).toEqual([]);
      expect(await eventStatus(seat)).toBe("CHARGED");
      expect(await bookingOf(seat)).toMatchObject({
        amountPaise: CARVED,
        refunds: [],
      });
    },
  );
});

describe("a session past the plan's limit is booked on a seat that was partly refunded", () => {
  it.each(["wallet", "accrual"] as const)(
    "the member is charged only what the refunds left of the seat (%s)",
    async (rail) => {
      const seat = await restoredSeat(rail);
      await refundSeat(seat, 280_000);
      const { id: programAssignmentId } =
        await prisma.programAssignment.findFirstOrThrow({
          where: { program: { contract: { organizationId: seat.orgId } } },
          select: { id: true },
        });
      await prisma.creditPoolConfig.updateMany({
        where: { program: { contract: { organizationId: seat.orgId } } },
        data: { overageBehavior: "CHARGE_MEMBER", creditBudgetPaise: 100_000 },
      });

      const due = await prisma.$transaction((tx) =>
        recordOverageAtCheckout({
          tx,
          programAssignmentId,
          utilization: {
            programType: "CREDIT_POOL",
            engagementsConsumedDelta: 1,
            engagementsUsedAfter: 2,
            consumedPaiseAfter: 100_000 + BASE,
            creditBudgetPaise: 100_000,
            usageLedgerEntryId: randomUUID(),
          },
          bookingPricePaise: BASE,
          priceExcludesGst: true,
          paymentId: seat.parentId,
          userId: seat.userId,
          organizationId: seat.orgId,
          paymentGateway: "RAZORPAY",
          isLazyAllocation: true,
        }),
      );

      // ₹200 is left of the ₹3,000 seat, so ₹200 of the ₹600 session moves to the member.
      expect(due).toMatchObject({ marginalPaise: 20_000 });
      expect((await bookingOf(seat)).amountPaise).toBe(280_000);
    },
  );
});
