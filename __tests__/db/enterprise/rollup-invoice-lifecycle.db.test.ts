/**
 * A monthly rollup invoice on real Postgres: cancelling its draft returns its
 * bookings to the next rollup exactly once, and on a mixed export invoice each
 * credit note reverses the tax of the booking it credits.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { PATCH as patchInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import {
  mintInvoiceRefundCreditNote,
  remainingOrgInvoiceCreditPaise,
} from "../../../lib/payments/operations/refund";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedConsultee } from "../booking/harness";
import {
  seedLicensedMember,
  seedUnpaidMemberOverage,
} from "../booking/harness-overage";

jest.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: jest.fn(async () => ({
    session: { user: { id: "u-1" } },
    member: { id: null, role: "BILLING_ADMIN" },
    org: { id: "org" },
  })),
}));

runAsRegisteredPlatform();

const BENGALURU = {
  registeredAddressLine1: "Doddakannelli, Sarjapur Road",
  registeredCity: "Bengaluru",
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};
const SAN_FRANCISCO = {
  registeredAddressLine1: "500 Howard Street",
  registeredCity: "San Francisco",
  registeredRegion: "California",
  registeredPostalCode: "94105",
  registeredCountryCode: "US",
};

async function seedOrg(
  region: "IN" | "US",
  taxInfo: { gstStateCode?: string } & Partial<typeof SAN_FRANCISCO>,
) {
  const org = await prisma.organization.create({
    data: {
      name: "Rollup org",
      slug: `rollup-${randomUUID()}`,
      status: "ACTIVE",
      dataResidencyRegion: region,
      taxInfo: { create: taxInfo },
    },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${randomUUID()}@db-tier.example.invalid`,
      fundingSource: "INVOICE",
    },
  });
  await prisma.organization.update({
    where: { id: org.id },
    data: { billingAccountId: account.id },
  });
  return org.id;
}

/** A delivered booking the organisation's monthly invoice funds, tax included in its legs. */
async function seedBooking(
  organizationId: string,
  userId: string,
  taxAmountPaise: number,
  legs: {
    source: "INVOICE_ACCRUAL" | "OVERAGE_INVOICE_ACCRUAL";
    amountPaise: number;
  }[],
) {
  const amountPaise = legs.reduce((sum, leg) => sum + leg.amountPaise, 0);
  return prisma.payment.create({
    data: {
      amountPaise,
      originalAmountPaise: amountPaise - taxAmountPaise,
      taxAmountPaise,
      paymentMethod: "NONE",
      paymentIntent: `invoice_dbtier_${randomUUID()}`,
      paymentGateway: "RAZORPAY",
      paymentStatus: "SUCCEEDED",
      gstRegime: "REGISTERED",
      userId,
      organizationId,
      legs: { create: legs },
    },
    select: { id: true, amountPaise: true },
  });
}

const cancelDraft = (orgId: string, invoiceId: string) =>
  patchInvoice(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ status: "CANCELLED" }),
    }),
    { params: Promise.resolve({ orgId, invoiceId }) },
  );

it("a cancelled draft's bookings, overage and purchase-order budget go to the next invoice exactly once", async () => {
  const { userId } = await seedConsultee();
  const orgId = await seedOrg("IN", { gstStateCode: "29" });
  const first = await seedBooking(orgId, userId, 1_800, [
    { source: "INVOICE_ACCRUAL", amountPaise: 10_000 },
    { source: "OVERAGE_INVOICE_ACCRUAL", amountPaise: 1_800 },
  ]);
  const second = await seedBooking(orgId, userId, 3_600, [
    { source: "INVOICE_ACCRUAL", amountPaise: 23_600 },
  ]);
  const bookings = [first.id, second.id].sort();
  const { assignmentId } = await seedLicensedMember(userId, 0);
  const overage = await prisma.overageEvent.create({
    data: {
      programAssignment: { connect: { id: assignmentId } },
      bookingUtilization: {
        create: {
          programAssignmentId: assignmentId,
          paymentId: first.id,
          priceAtBookingPaise: 10_000,
          wasOverage: true,
        },
      },
      overageBehavior: "CHARGE_ORG",
      marginalPaise: 1_800,
    },
  });
  const order = await prisma.purchaseOrder.create({
    data: {
      organizationId: orgId,
      poNumber: "PO-1",
      poDate: new Date("2026-04-01T00:00:00Z"),
      totalAmountPaise: 100_000,
      remainingAmountPaise: 100_000,
    },
  });

  // No registered address yet, so the rollup holds its invoice as a draft.
  const held = await rollupOrgInvoiceAccruals({ organizationId: orgId });
  expect(held.heldForAddress).toBe(true);
  expect((await cancelDraft(orgId, held.invoiceId!)).status).toBe(200);
  expect(
    await prisma.overageEvent.findUnique({
      where: { id: overage.id },
      select: { chargeStatus: true, invoiceLineItemId: true, settledAt: true },
    }),
  ).toMatchObject({
    chargeStatus: "PENDING",
    invoiceLineItemId: null,
    settledAt: null,
  });

  await prisma.organizationTaxInfo.update({
    where: { organizationId: orgId },
    data: BENGALURU,
  });
  const billed = await rollupOrgInvoiceAccruals({ organizationId: orgId });
  const again = await rollupOrgInvoiceAccruals({ organizationId: orgId });

  expect(billed).toMatchObject({ billedPaymentCount: 2, totalPaise: 35_400 });
  expect(again.invoiceId).toBeNull();
  const invoice = await prisma.organizationInvoice.findUniqueOrThrow({
    where: { id: billed.invoiceId! },
    select: {
      status: true,
      purchaseOrderId: true,
      lineItems: { select: { id: true, paymentId: true } },
      billedPayments: { select: { id: true } },
    },
  });
  expect(invoice.status).toBe("ISSUED");
  expect(invoice.billedPayments.map((p) => p.id).sort()).toEqual(bookings);
  expect(invoice.lineItems.map((l) => l.paymentId).sort()).toEqual(bookings);
  expect(
    await prisma.overageEvent.findUnique({
      where: { id: overage.id },
      select: { chargeStatus: true, invoiceLineItemId: true },
    }),
  ).toMatchObject({
    chargeStatus: "ACCRUED",
    invoiceLineItemId: invoice.lineItems.find((l) => l.paymentId === first.id)!
      .id,
  });
  // The draft's draw came back and the new invoice drew once.
  expect(invoice.purchaseOrderId).toBe(order.id);
  expect(
    await prisma.purchaseOrder.findUnique({
      where: { id: order.id },
      select: { remainingAmountPaise: true },
    }),
  ).toMatchObject({ remainingAmountPaise: 64_600 });
});

describe("credit notes on an export rollup of one zero-rated and one taxed booking", () => {
  const OLD_ENV = process.env;
  beforeAll(() => {
    process.env = {
      ...OLD_ENV,
      PLATFORM_LUT_NUMBER: "AD0604270012345",
      PLATFORM_LUT_VALID_TILL: "2099-03-31",
    };
  });
  afterAll(() => {
    process.env = OLD_ENV;
  });

  async function seedMixedInvoice() {
    const { userId } = await seedConsultee();
    const orgId = await seedOrg("US", SAN_FRANCISCO);
    const zeroRated = await seedBooking(orgId, userId, 0, [
      { source: "INVOICE_ACCRUAL", amountPaise: 10_000 },
    ]);
    const taxed = await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const { invoiceId } = await rollupOrgInvoiceAccruals({
      organizationId: orgId,
    });
    const overageOn = async (booking: typeof taxed) => {
      const side = await seedUnpaidMemberOverage(booking, userId);
      return prisma.overageEvent.findFirstOrThrow({
        where: { paymentId: side.id },
        select: { id: true },
      });
    };
    return {
      invoiceId: invoiceId!,
      zeroRated,
      taxed,
      overageOfZeroRated: await overageOn(zeroRated),
      overageOfTaxed: await overageOn(taxed),
    };
  }

  const creditOverage = async (
    invoiceId: string,
    overageEventId: string,
    supplyPaymentId: string,
    exactSubtotalPaise: number,
  ) => {
    const { creditNoteId } = await prisma.$transaction((tx) =>
      mintInvoiceRefundCreditNote(tx, {
        invoiceId,
        overageEventId,
        supplyPaymentId,
        exactSubtotalPaise,
        reason: "overage paid by the member",
      }),
    );
    return prisma.creditNote.findUniqueOrThrow({
      where: { id: creditNoteId! },
      select: { subtotalPaise: true, igstPaise: true, totalPaise: true },
    });
  };

  it("reverses each booking at its own rate, and a void reverses exactly the tax that is left", async () => {
    const s = await seedMixedInvoice();

    expect(
      await creditOverage(s.invoiceId, s.overageOfTaxed.id, s.taxed.id, 1_000),
    ).toMatchObject({
      subtotalPaise: 1_000,
      igstPaise: 180,
      totalPaise: 1_180,
    });
    expect(
      await creditOverage(
        s.invoiceId,
        s.overageOfZeroRated.id,
        s.zeroRated.id,
        2_000,
      ),
    ).toMatchObject({ subtotalPaise: 2_000, igstPaise: 0, totalPaise: 2_000 });

    const voided = await prisma.$transaction(async (tx) => {
      const invoice = await tx.organizationInvoice.findUniqueOrThrow({
        where: { id: s.invoiceId },
      });
      const amountPaise = await remainingOrgInvoiceCreditPaise(tx, invoice);
      const { creditNoteId } = await mintInvoiceRefundCreditNote(tx, {
        invoiceId: s.invoiceId,
        voidedInvoiceId: s.invoiceId,
        amountPaise,
        reason: "void",
      });
      return tx.creditNote.findUniqueOrThrow({
        where: { id: creditNoteId! },
        select: { subtotalPaise: true, igstPaise: true, totalPaise: true },
      });
    });
    expect(voided).toMatchObject({
      subtotalPaise: 17_000,
      igstPaise: 1_620,
      totalPaise: 18_620,
    });
  });

  it("caps a credit at what is left of the booking, not of the whole invoice", async () => {
    const s = await seedMixedInvoice();
    expect(
      await creditOverage(s.invoiceId, s.overageOfTaxed.id, s.taxed.id, 15_000),
    ).toMatchObject({
      subtotalPaise: 10_000,
      igstPaise: 1_800,
      totalPaise: 11_800,
    });
  });
});
