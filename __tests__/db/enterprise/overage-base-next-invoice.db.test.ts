/**
 * A member's ₹600 left unpaid on a ₹3,000 booking whose ₹2,400 is already on an
 * invoice, on real Postgres: the organisation's next invoice carries what it still
 * owes of the ₹600, once, and a member who pays late never makes it pay twice.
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
  requireOrgAccess: async () => ({
    session: { user: { id: "u-1" } },
    member: { id: null, role: "BILLING_ADMIN" },
  }),
}));
/** Stops a refund once it has looked for bases to lower, before it commits. */
const afterLowering = vi.hoisted(() => ({
  park: null as null | (() => Promise<void>),
}));
vi.mock("../../../lib/payments/billing/overage-base-carve", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/payments/billing/overage-base-carve")
  >("../../../lib/payments/billing/overage-base-carve");
  return {
    ...actual,
    lowerBaseAccrualsAfterRefund: async (
      ...args: Parameters<typeof actual.lowerBaseAccrualsAfterRefund>
    ) => {
      await actual.lowerBaseAccrualsAfterRefund(...args);
      await afterLowering.park?.();
    },
  };
});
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

import { PATCH as patchInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { POST as payOverage } from "../../../app/api/overage/[overageEventId]/order/route";
import { runTimeoutMemberOverages } from "../../../jobs/billing/timeout-member-overages";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { voidOrgInvoice } from "../../../lib/payments/billing/org-invoice-void";
import { restoreOverageBaseCarve } from "../../../lib/payments/billing/overage-base-carve";
import { transitionOverage } from "../../../lib/payments/billing/overage-transitions";
import { settleFailedMemberOverageAsOrg } from "../../../lib/payments/billing/overage-settlement";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import {
  handleOverageMemberFailure,
  handleOverageMemberSuccess,
} from "../../../lib/payments/webhooks/overage-handlers";
import prisma from "../../../lib/prisma";
import { sweepAbandonedOverageCharges } from "../../../scripts/cleanup/sweep-abandoned-overage-charges";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { gate, untilLockWaiter } from "../booking/harness";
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

type Seat = CarvedSeat;

/** Without a registered address an invoice stays a draft. */
const registerOrg = (seat: Seat, status: "ISSUED" | "DRAFT") =>
  prisma.organizationTaxInfo.create({
    data: {
      organizationId: seat.orgId,
      gstStateCode: "29",
      ...(status === "ISSUED" && {
        registeredAddressLine1: "Doddakannelli, Sarjapur Road",
        registeredCity: "Bengaluru",
        registeredPostalCode: "560035",
        registeredCountryCode: "IN",
      }),
    },
  });

/** The ₹2,400 booking of four sessions on an invoice of its own. */
async function invoicedSeat(
  status: "ISSUED" | "DRAFT" = "ISSUED",
  seed: (rail: "INVOICE_ACCRUAL") => Promise<Seat> = seedJournalledSeat,
) {
  const seat = await seed("INVOICE_ACCRUAL");
  await registerOrg(seat, status);
  const first = await bill(seat);
  expect(first).toMatchObject({ totalPaise: CARVED });
  return { ...seat, firstInvoiceId: first.invoiceId! };
}

const bill = (seat: Seat) =>
  rollupOrgInvoiceAccruals({ organizationId: seat.orgId });
/** The gateway says the charge's current order failed: a refund of the booking may have replaced the first one. */
const fail = async ({ sideId }: Seat) =>
  handleOverageMemberFailure(
    (
      await prisma.payment.findUniqueOrThrow({
        where: { id: sideId },
        select: { paymentIntent: true },
      })
    ).paymentIntent,
  );
const payLate = (seat: Seat) =>
  handleOverageMemberSuccess(
    seat.sideOrder,
    BASE,
    `pay_${seat.sideId.replaceAll("-", "").slice(-14)}`,
  );
const refundSeat = (seat: Seat, amountPaise: number) =>
  refundBookingPayment({
    paymentId: seat.parentId,
    amountPaise,
    reason: "the learner left",
  });
const voidToRebill = (seat: Seat, invoiceId: string) =>
  prisma.$transaction((tx) =>
    voidOrgInvoice(tx, {
      organizationId: seat.orgId,
      invoiceId,
      mode: "REBILL",
      reason: "wrong details",
      actorOrgMembershipId: "__admin_stub_ops",
    }),
  );

/** The member's charge, what went back to them, the notes the organisation got and what the ledger says it owes. */
async function stateOf(seat: Seat) {
  const event = await prisma.overageEvent.findUniqueOrThrow({
    where: { id: seat.eventId },
    select: { chargeStatus: true },
  });
  const refunds = await prisma.refund.count({
    where: { paymentId: seat.sideId },
  });
  const notes = await prisma.creditNote.findMany({
    where: { organizationId: seat.orgId, voidedInvoiceId: null },
    orderBy: { createdAt: "asc" },
    select: { invoiceId: true, totalPaise: true },
  });
  const entries = await prisma.ledgerEntry.findMany({
    where: {
      account: { kind: "ORG_RECEIVABLE", organizationId: seat.orgId },
    },
    select: { direction: true, amountPaise: true },
  });
  return {
    charge: event.chargeStatus,
    returnedToMember: refunds,
    notes: notes.map((n) => [n.invoiceId, Number(n.totalPaise)]),
    receivablePaise: entries.reduce(
      (sum, e) =>
        sum + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
      0,
    ),
  };
}

async function retry(seat: Seat) {
  signedIn.userId = seat.userId;
  return payOverage(
    new NextRequest("http://x/api/overage/e/order", { method: "POST" }),
    { params: Promise.resolve({ overageEventId: seat.eventId }) },
  );
}

/** The charge's newest order fails. */
async function failRetried(seat: Seat) {
  const { paymentIntent } = await prisma.payment.findUniqueOrThrow({
    where: { id: seat.sideId },
    select: { paymentIntent: true },
  });
  await handleOverageMemberFailure(paymentIntent);
}

const cancelDraft = (seat: Seat, invoiceId: string) =>
  patchInvoice(
    new NextRequest("http://x/api", {
      method: "PATCH",
      body: JSON.stringify({ status: "CANCELLED" }),
    }),
    { params: Promise.resolve({ orgId: seat.orgId, invoiceId }) },
  );

describe("the member's charge fails after the booking was invoiced", () => {
  const age = (seat: Seat, days: number, neverStarted = false) =>
    prisma.$transaction([
      prisma.overageEvent.update({
        where: { id: seat.eventId },
        data: { createdAt: new Date(Date.now() - days * 86_400_000) },
      }),
      ...(neverStarted
        ? [
            prisma.payment.update({
              where: { id: seat.sideId },
              data: { paymentIntent: `overage:${seat.parentId}` },
            }),
          ]
        : []),
    ]);
  it.each([
    ["the gateway declines it", fail],
    [
      "it was never started",
      async (seat: Seat) => {
        await age(seat, 8, true);
        await sweepAbandonedOverageCharges();
      },
    ],
    [
      "it runs out of time",
      async (seat: Seat) => {
        await age(seat, 15);
        await runTimeoutMemberOverages({});
      },
    ],
  ])("%s: the next invoice carries the base, once", async (_door, end) => {
    const seat = await invoicedSeat();
    await end(seat);

    expect(await stateOf(seat)).toMatchObject({
      charge: "FAILED",
      receivablePaise: SEAT,
    });
    const next = await bill(seat);
    expect(next).toMatchObject({ billedPaymentCount: 1, totalPaise: BASE });
    expect(next.invoiceId).not.toBe(seat.firstInvoiceId);
    expect((await bill(seat)).invoiceId).toBeNull();
    // Nobody is left to bill it by hand.
    await expect(
      prisma.$transaction((tx) =>
        settleFailedMemberOverageAsOrg(tx, {
          organizationId: seat.orgId,
          overageEventId: seat.eventId,
        }),
      ),
    ).rejects.toMatchObject({ code: "OVERAGE_BASE_RESTORABLE" });
  });

  it("leaves a draft as it was drafted and bills the base on the invoice after it", async () => {
    const seat = await invoicedSeat("DRAFT");
    await fail(seat);
    expect(await bill(seat)).toMatchObject({ totalPaise: BASE });
  });

  it("bills it once when the invoice is made while the charge fails", async () => {
    const seat = await seedCarvedSeat("INVOICE_ACCRUAL");
    const parked = gate();
    // The run has put the booking on an invoice and waits to commit.
    const run = prisma.$transaction(
      async (tx) => {
        const invoice = await tx.organizationInvoice.create({
          data: {
            organizationId: seat.orgId,
            billingAccountId: seat.billingAccountId,
            invoiceNumber: randomUUID().slice(0, 16),
            status: "DRAFT",
            dueDate: new Date(),
            subtotalPaise: CARVED,
            totalPaise: CARVED,
          },
          select: { id: true },
        });
        await tx.payment.update({
          where: { id: seat.parentId },
          data: { billableToOrgInvoiceId: invoice.id },
        });
        await parked.park();
      },
      { timeout: 20_000 },
    );
    await parked.arrived;
    const failing = fail(seat);
    await untilLockWaiter();
    parked.open();
    await Promise.all([run, failing]);

    await registerOrg(seat, "DRAFT");
    expect(await bill(seat)).toMatchObject({ totalPaise: BASE });
    expect((await bill(seat)).invoiceId).toBeNull();
  });
});

it("bills an export organisation the base of a taxed booking without calling it zero-rated", async () => {
  const seat = await seedCarvedSeat("INVOICE_ACCRUAL");
  await prisma.organization.update({
    where: { id: seat.orgId },
    data: {
      dataResidencyRegion: "US",
      taxInfo: {
        create: {
          registeredAddressLine1: "500 Howard Street",
          registeredCity: "San Francisco",
          registeredRegion: "California",
          registeredPostalCode: "94105",
          registeredCountryCode: "US",
        },
      },
    },
  });
  await prisma.payment.update({
    where: { id: seat.parentId },
    data: { taxAmountPaise: 45_763 },
  });
  await bill(seat);
  await fail(seat);
  expect(await bill(seat)).toMatchObject({
    subtotalPaise: BASE,
    totalPaise: BASE,
    heldForLut: false,
  });
});

describe("the member pays after all", () => {
  it("before it is billed: the money is kept, and nobody is billed or credited", async () => {
    const seat = await invoicedSeat();
    await fail(seat);
    await payLate(seat);

    expect((await bill(seat)).invoiceId).toBeNull();
    expect(await stateOf(seat)).toEqual({
      charge: "CHARGED",
      returnedToMember: 0,
      notes: [],
      receivablePaise: CARVED,
    });
  });

  it("after it is billed: the invoice that billed it is credited, and a new bill leaves it out", async () => {
    const seat = await invoicedSeat();
    await fail(seat);
    const { invoiceId } = await bill(seat);
    await payLate(seat);

    expect(await stateOf(seat)).toEqual({
      charge: "CHARGED",
      returnedToMember: 0,
      notes: [[invoiceId, BASE]],
      receivablePaise: CARVED,
    });
    // Its note settled it, so there is nothing to void and nothing to bill again.
    await expect(voidToRebill(seat, invoiceId!)).rejects.toMatchObject({
      code: "INVOICE_PAID_USE_REFUND",
    });
    expect((await bill(seat)).invoiceId).toBeNull();
  });

  it("while it sits on a draft: the draft is billed again without it", async () => {
    const seat = await invoicedSeat("DRAFT");
    await fail(seat);
    const { invoiceId } = await bill(seat);
    await payLate(seat);
    expect(await stateOf(seat)).toMatchObject({
      charge: "CHARGED",
      notes: [],
      receivablePaise: CARVED,
    });

    expect((await cancelDraft(seat, invoiceId!)).status).toBe(200);
    expect((await bill(seat)).invoiceId).toBeNull();
  });

  it("pays again from the charge page until it is billed, and is refused after", async () => {
    const seat = await invoicedSeat();
    await fail(seat);
    expect((await retry(seat)).status).toBe(200);
    expect((await stateOf(seat)).receivablePaise).toBe(CARVED);
    expect((await bill(seat)).invoiceId).toBeNull();

    // The second try fails as well: the base is billed once, not twice.
    await failRetried(seat);
    expect((await stateOf(seat)).receivablePaise).toBe(SEAT);
    expect(await bill(seat)).toMatchObject({ totalPaise: BASE });
    expect((await retry(seat)).status).toBe(409);
  });
});

it("a session scheduled after the booking was journalled is owed once, however often its charge fails", async () => {
  const seat = await invoicedSeat("ISSUED", seedLaterCarvedSeat);
  await fail(seat);
  expect((await stateOf(seat)).receivablePaise).toBe(SEAT);
  await retry(seat);
  expect((await stateOf(seat)).receivablePaise).toBe(CARVED);
  await failRetried(seat);
  expect((await stateOf(seat)).receivablePaise).toBe(SEAT);
  expect(await bill(seat)).toMatchObject({ totalPaise: BASE });
});

// Postgres rolls back whoever's one-second deadlock check runs once both wait on each other.
it.each([
  ["the retry", 0],
  ["the cancel", 1_300],
])(
  "the member retries while the organisation cancels the draft: both go through, with %s rolled back first",
  async (_victim, waitMs) => {
    const seat = await seedCarvedSeat("INVOICE_ACCRUAL");
    await registerOrg(seat, "DRAFT");
    await fail(seat);
    const { invoiceId, totalPaise } = await bill(seat);
    expect(totalPaise).toBe(SEAT);
    const parked = gate();
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE id = ${seat.orgId}::uuid FOR UPDATE`;
        await parked.park();
      },
      { timeout: 20_000 },
    );
    await parked.arrived;
    // The cancel stops at its audit row with the invoice in its hands; the retry then holds the booking and waits for the invoice.
    const cancelled = cancelDraft(seat, invoiceId!);
    await untilLockWaiter();
    const retried = retry(seat);
    await untilLockWaiter(5_000, 2);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    parked.open();
    await holder;

    expect((await cancelled).status).toBe(200);
    expect((await retried).status).toBe(200);
    expect((await stateOf(seat)).charge).toBe("PENDING");
    expect(await bill(seat)).toMatchObject({
      billedPaymentCount: 1,
      totalPaise: CARVED,
    });
  },
);

describe("the booking's invoice is voided to bill again", () => {
  it("bills the booking and the base together, once each", async () => {
    const seat = await invoicedSeat();
    await fail(seat);
    await voidToRebill(seat, seat.firstInvoiceId);
    const both = await bill(seat);
    expect(both).toMatchObject({ billedPaymentCount: 2, totalPaise: SEAT });

    await payLate(seat);
    await refundSeat(seat, CARVED);
    // The booking's own line is credited whole, the member's ₹600 beside it.
    expect(await stateOf(seat)).toMatchObject({
      notes: [
        [both.invoiceId, BASE],
        [both.invoiceId, CARVED],
      ],
      receivablePaise: 0,
    });
  });
});

describe("half the booking is refunded at the moment the charge fails", () => {
  const nextBill = async (seat: Seat) => (await bill(seat)).totalPaise;

  it("the refund has read the charge as still unpaid and holds the booking: one of them waits, and half is owed", async () => {
    const seat = await invoicedSeat();
    const parked = gate();
    afterLowering.park = () => parked.park();
    const refund = refundSeat(seat, CARVED / 2);
    await parked.arrived;
    afterLowering.park = null;
    const failing = fail(seat);
    await untilLockWaiter();
    parked.open();
    await Promise.all([refund, failing]);
    // Either may be the one the database stops and tries again; a charge the refund reached first waits for its new order.
    if ((await stateOf(seat)).charge === "PENDING") await fail(seat);
    expect(await nextBill(seat)).toBe(BASE / 2);
  });

  it("the refund holds the booking first: the failing charge waits and counts it", async () => {
    const seat = await invoicedSeat();
    const parked = gate();
    const refund = prisma.$transaction(
      async (tx) => {
        await tx.refund.create({
          data: {
            paymentId: seat.parentId,
            amountPaise: CARVED / 2,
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
    const failing = fail(seat);
    await untilLockWaiter();
    parked.open();
    await Promise.all([refund, failing]);
    expect(await nextBill(seat)).toBe(BASE / 2);
  });

  it("the failing charge holds the booking first: the refund waits and lowers the base", async () => {
    const seat = await invoicedSeat();
    const parked = gate();
    // The failure webhook's own transaction, stopped before it commits.
    const failing = prisma.$transaction(
      async (tx) => {
        await tx.payment.update({
          where: { id: seat.sideId },
          data: { paymentStatus: "FAILED" },
        });
        await transitionOverage(tx, { id: seat.eventId }, "FAILED");
        await restoreOverageBaseCarve(tx, { overageEventId: seat.eventId });
        await parked.park();
      },
      { timeout: 20_000 },
    );
    await parked.arrived;
    const refund = refundSeat(seat, CARVED / 2);
    await untilLockWaiter();
    parked.open();
    await Promise.all([failing, refund]);
    expect(await nextBill(seat)).toBe(BASE / 2);
  });
});

describe("the booking is refunded before the base is billed", () => {
  it.each([
    ["in full, and nothing more is billed", CARVED, null, 0],
    ["by half, and half the base is billed", CARVED / 2, BASE / 2, SEAT / 2],
  ])("%s", async (_label, refunded, billed, receivablePaise) => {
    const seat = await invoicedSeat();
    await fail(seat);
    await refundSeat(seat, refunded);

    expect(await stateOf(seat)).toMatchObject({ receivablePaise });
    const next = await bill(seat);
    expect(next.invoiceId === null ? null : next.totalPaise).toBe(billed);
  });

  it("by half before the charge fails, and half the base is billed", async () => {
    const seat = await invoicedSeat();
    await refundSeat(seat, CARVED / 2);
    await fail(seat);
    expect(await bill(seat)).toMatchObject({ totalPaise: BASE / 2 });
  });
});
