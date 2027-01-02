/**
 * An organisation invoice's life on real Postgres: a cancelled draft returns what
 * it billed exactly once, a draft is issued only while it equals its bookings,
 * and each credit note takes off the invoice what the books took off.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import { PATCH as patchInvoice } from "../../../app/api/organizations/[orgId]/billing-account/invoices/[invoiceId]/route";
import { runGenerateSubscriptionInvoices } from "../../../jobs/billing/generate-subscription-invoices";
import { issueDraftOrgInvoice } from "../../../lib/payments/billing/create-org-invoice";
import { indianFiscalYear } from "../../../lib/payments/billing/invoice-numbering";
import { rollupOrgInvoiceAccruals } from "../../../lib/payments/billing/invoice-rollup";
import { postLedgerTxn } from "../../../lib/payments/ledger/post";
import { voidOrgInvoice } from "../../../lib/payments/billing/org-invoice-void";
import {
  applyRefundCascade,
  mintInvoiceRefundCreditNote,
  mintRefundCreditNote,
  remainingOrgInvoiceCreditPaise,
} from "../../../lib/payments/operations/refund";
import { handleOverageMemberSuccess } from "../../../lib/payments/webhooks/overage-handlers";
import { toPlain } from "../../../lib/data/serialize";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { seedLearner } from "../booking/harness";
import {
  seedLicensedMember,
  seedUnpaidMemberOverage,
} from "../booking/harness-overage";

vi.mock("../../../lib/auth-helpers", () => ({
  requireOrgAccess: vi.fn(async function () {
    return {
      session: { user: { id: "u-1" } },
      member: { id: null, role: "BILLING_ADMIN" },
      org: { id: "org" },
    };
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

/** The journal its checkout posts: the organisation owes the booking. */
const journalBooking = (
  organizationId: string,
  { id, amountPaise }: { id: string; amountPaise: number },
) =>
  prisma.$transaction((tx) =>
    postLedgerTxn(tx, {
      idempotencyKey: `booking:${id}`,
      kind: "BOOKING",
      paymentId: id,
      postings: [
        {
          account: { kind: "ORG_RECEIVABLE", organizationId },
          direction: "DEBIT",
          amountPaise,
        },
        {
          account: { kind: "PLATFORM_FEE" },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    }),
  );

const cancelDraft = (orgId: string, invoiceId: string) =>
  patchInvoice(
    new NextRequest("http://localhost/x", {
      method: "PATCH",
      body: JSON.stringify({ status: "CANCELLED" }),
    }),
    { params: Promise.resolve({ orgId, invoiceId }) },
  );

it("a cancelled draft's bookings, overage and purchase-order budget go to the next invoice exactly once", async () => {
  const { userId } = await seedLearner();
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

const addBengaluru = (orgId: string) =>
  prisma.organizationTaxInfo.update({
    where: { organizationId: orgId },
    data: BENGALURU,
  });

const issueDraft = (orgId: string, invoiceId: string) =>
  prisma.$transaction((tx) =>
    issueDraftOrgInvoice(tx, {
      orgId,
      invoiceId,
      purchaseOrderId: null,
      actorOrgMembershipId: "__admin_stub_ops",
    }),
  );

const seedRefund = (paymentId: string, amountPaise: number) =>
  prisma.refund.create({
    data: {
      paymentId,
      amountPaise,
      reason: "refund",
      refundId: `rfnd_${randomUUID()}`,
      status: "SUCCEEDED",
      paymentGateway: "RAZORPAY",
    },
  });

/** The booking's member overage: its 1,000-paise base went back to the organisation when the member let it lapse. */
async function seedLapsedOverage(
  booking: { id: string; amountPaise: number },
  userId: string,
  organizationId: string,
) {
  const side = await seedUnpaidMemberOverage(booking, userId);
  await prisma.payment.update({
    where: { id: side.id },
    data: { paymentStatus: "FAILED", organizationId },
  });
  const { id } = await prisma.overageEvent.findFirstOrThrow({
    where: { paymentId: side.id },
    select: { id: true },
  });
  await prisma.overageEvent.update({
    where: { id },
    data: { basePaise: 1_000, chargeStatus: "FAILED" },
  });
  return { id: side.id, paymentIntent: side.paymentIntent!, overageId: id };
}

describe("a draft whose booking changed after it was drafted", () => {
  it.each([
    [
      "a refund",
      5_900,
      async (booking: { id: string; amountPaise: number }) => {
        const refund = await seedRefund(booking.id, 5_900);
        await prisma.$transaction((tx) =>
          applyRefundCascade(tx, {
            paymentId: booking.id,
            refundId: refund.id,
            amountPaise: 5_900,
            reason: "refund",
          }),
        );
      },
    ],
    [
      "a late member overage",
      10_800,
      async (
        booking: { id: string; amountPaise: number },
        userId: string,
        orgId: string,
      ) => {
        const side = await seedLapsedOverage(booking, userId, orgId);
        await handleOverageMemberSuccess(side.paymentIntent, 23_600);
      },
    ],
  ])(
    "is not issued after %s; its cancel returns the whole draw and the next rollup bills what is left",
    async (_label, owedPaise, change) => {
      const { userId } = await seedLearner();
      const orgId = await seedOrg("IN", { gstStateCode: "29" });
      const booking = await seedBooking(orgId, userId, 1_800, [
        { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
      ]);
      const order = await prisma.purchaseOrder.create({
        data: {
          organizationId: orgId,
          poNumber: "PO-1",
          poDate: new Date("2026-04-01T00:00:00Z"),
          totalAmountPaise: 100_000,
          remainingAmountPaise: 100_000,
        },
      });
      const held = await rollupOrgInvoiceAccruals({ organizationId: orgId });
      expect(held.heldForAddress).toBe(true);
      await addBengaluru(orgId);
      await change(booking, userId, orgId);

      await expect(issueDraft(orgId, held.invoiceId!)).rejects.toMatchObject({
        code: "INVOICE_BOOKINGS_CHANGED",
        httpStatus: 409,
      });

      expect((await cancelDraft(orgId, held.invoiceId!)).status).toBe(200);
      const billed = await rollupOrgInvoiceAccruals({ organizationId: orgId });
      expect(billed.totalPaise).toBe(owedPaise);
      expect(
        await prisma.purchaseOrder.findUnique({
          where: { id: order.id },
          select: { remainingAmountPaise: true },
        }),
      ).toMatchObject({ remainingAmountPaise: 100_000 - owedPaise });
    },
  );

  it("drafted in one financial year and issued in the next, takes the next number of the year it is issued in", async () => {
    const { userId } = await seedLearner();
    const orgId = await seedOrg("IN", { gstStateCode: "29" });
    await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const held = await rollupOrgInvoiceAccruals({ organizationId: orgId });
    const thisYear = indianFiscalYear(new Date());
    // The draft as it was numbered before 1 April.
    const draft = await prisma.organizationInvoice.update({
      where: { id: held.invoiceId! },
      data: {
        fiscalYear: thisYear - 1,
        invoiceNumber: `OLD-${thisYear - 1}-0007`,
      },
      select: { invoiceNumber: true },
    });
    await addBengaluru(orgId);

    const issued = await issueDraft(orgId, held.invoiceId!);

    const row = await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: held.invoiceId! },
      select: { invoiceNumber: true, fiscalYear: true, status: true },
    });
    expect(row.status).toBe("ISSUED");
    expect(row.fiscalYear).toBe(thisYear);
    expect(row.invoiceNumber).toMatch(new RegExp(`-${thisYear}-\\d{4}$`));
    expect(row.invoiceNumber).not.toBe(draft.invoiceNumber);
    expect(issued.invoiceNumber).toBe(row.invoiceNumber);
  });

  it("drafted and issued in the same financial year, keeps its number", async () => {
    const { userId } = await seedLearner();
    const orgId = await seedOrg("IN", { gstStateCode: "29" });
    await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const held = await rollupOrgInvoiceAccruals({ organizationId: orgId });
    const before = await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: held.invoiceId! },
      select: { invoiceNumber: true },
    });
    await addBengaluru(orgId);
    expect(await issueDraft(orgId, held.invoiceId!)).toMatchObject({
      invoiceNumber: before.invoiceNumber,
    });
  });

  it("is issued while its bookings still equal it", async () => {
    const { userId } = await seedLearner();
    const orgId = await seedOrg("IN", { gstStateCode: "29" });
    await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const held = await rollupOrgInvoiceAccruals({ organizationId: orgId });
    await addBengaluru(orgId);
    expect(await issueDraft(orgId, held.invoiceId!)).toMatchObject({
      totalPaise: 11_800,
    });
  });
});

it("a late member overage on an issued invoice moves the note, the receivable and no tax by the same base", async () => {
  const { userId } = await seedLearner();
  const orgId = await seedOrg("IN", { gstStateCode: "29", ...BENGALURU });
  const booking = await seedBooking(orgId, userId, 1_800, [
    { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
  ]);
  await journalBooking(orgId, booking);
  const { invoiceId } = await rollupOrgInvoiceAccruals({
    organizationId: orgId,
  });
  const side = await seedLapsedOverage(booking, userId, orgId);
  await handleOverageMemberSuccess(side.paymentIntent, 23_600);

  expect(
    await prisma.creditNote.findFirstOrThrow({
      where: { overageEventId: side.overageId },
      select: {
        invoiceId: true,
        subtotalPaise: true,
        igstPaise: true,
        totalPaise: true,
        isCommercial: true,
      },
    }),
  ).toMatchObject({
    invoiceId,
    subtotalPaise: 1_000,
    igstPaise: 0,
    totalPaise: 1_000,
    isCommercial: true,
  });
  const journal = await prisma.ledgerTransaction.findUniqueOrThrow({
    where: { idempotencyKey: `overage-recarve-invoice:${side.id}` },
    select: {
      entries: {
        select: {
          direction: true,
          amountPaise: true,
          account: { select: { kind: true } },
        },
      },
    },
  });
  expect(
    journal.entries.map((e) => [e.account.kind, e.direction, e.amountPaise]),
  ).toEqual(
    expect.arrayContaining([
      ["DISCOUNT", "DEBIT", 1_000],
      ["ORG_RECEIVABLE", "CREDIT", 1_000],
    ]),
  );
  expect(journal.entries).toHaveLength(2);
});

describe("an issued invoice voided to bill again after a member paid an overage base late", () => {
  async function seedLatePaid() {
    const { userId } = await seedLearner();
    const orgId = await seedOrg("IN", { gstStateCode: "29", ...BENGALURU });
    const booking = await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const { invoiceId } = await rollupOrgInvoiceAccruals({
      organizationId: orgId,
    });
    const side = await seedLapsedOverage(booking, userId, orgId);
    await handleOverageMemberSuccess(side.paymentIntent, 23_600);
    return { orgId, booking, invoiceId: invoiceId! };
  }
  const voidToRebill = (organizationId: string, invoiceId: string) =>
    prisma.$transaction((tx) =>
      voidOrgInvoice(tx, {
        organizationId,
        invoiceId,
        mode: "REBILL",
        reason: "wrong details",
        actorOrgMembershipId: "__admin_stub_ops",
      }),
    );

  it("leaves the base out of every later invoice, and its tax in", async () => {
    const { orgId, invoiceId } = await seedLatePaid();

    await voidToRebill(orgId, invoiceId);
    const second = await rollupOrgInvoiceAccruals({ organizationId: orgId });
    expect(second).toMatchObject({
      billedPaymentCount: 1,
      totalPaise: 10_800,
      subtotalPaise: 9_000,
    });

    // Voided and billed again, the base comes off once only.
    await voidToRebill(orgId, second.invoiceId!);
    expect(
      await rollupOrgInvoiceAccruals({ organizationId: orgId }),
    ).toMatchObject({ totalPaise: 10_800, subtotalPaise: 9_000 });
  });

  it("is voided while a refund of the booking is still on its way, and bills only what both leave", async () => {
    const { orgId, booking, invoiceId } = await seedLatePaid();
    const { id: refundId } = await prisma.refund.create({
      data: {
        paymentId: booking.id,
        amountPaise: 10_300,
        reason: "refund",
        refundId: `internal_${randomUUID()}`,
        status: "PENDING",
        paymentGateway: "RAZORPAY",
      },
      select: { id: true },
    });

    await voidToRebill(orgId, invoiceId);

    // The 1,000 base came off when it was credited, so 500 is left once the refund counts.
    expect(
      await prisma.payment.findUnique({
        where: { id: booking.id },
        select: { amountPaise: true, billableToOrgInvoiceId: true },
      }),
    ).toMatchObject({ amountPaise: 10_800, billableToOrgInvoiceId: null });
    await prisma.$transaction((tx) =>
      applyRefundCascade(tx, {
        paymentId: booking.id,
        refundId,
        amountPaise: 10_300,
        reason: "refund",
      }),
    );
    expect(
      await rollupOrgInvoiceAccruals({ organizationId: orgId }),
    ).toMatchObject({ totalPaise: 500 });
  });

  it("bills nothing for a booking refunded in full since", async () => {
    const { orgId, booking, invoiceId } = await seedLatePaid();
    const refund = await seedRefund(booking.id, 10_800);
    await prisma.$transaction((tx) =>
      applyRefundCascade(tx, {
        paymentId: booking.id,
        refundId: refund.id,
        amountPaise: 10_800,
        reason: "refund",
      }),
    );

    // Its notes settled it, so there is nothing to void and nothing to bill again.
    await expect(voidToRebill(orgId, invoiceId)).rejects.toMatchObject({
      code: "INVOICE_PAID_USE_REFUND",
    });
    expect(
      (await rollupOrgInvoiceAccruals({ organizationId: orgId })).invoiceId,
    ).toBeNull();
  });
});

describe("a licence renewal held as a draft", () => {
  const DAY_MS = 86_400_000;
  async function seedRenewal() {
    const orgId = await seedOrg("IN", { gstStateCode: "29" });
    const { billingAccountId } = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { billingAccountId: true },
    });
    const contract = await prisma.contract.create({
      data: {
        organizationId: orgId,
        billingAccountId: billingAccountId!,
        status: "ACTIVE",
        effectiveFrom: new Date(Date.now() - 90 * DAY_MS),
      },
    });
    const cycleEnd = new Date(Date.now() - DAY_MS);
    const subscription = await prisma.billingSubscription.create({
      data: {
        contractId: contract.id,
        billingAccountId: billingAccountId!,
        model: "FLAT_FEE",
        cycle: "MONTHLY",
        flatFeePaise: 100_000,
        currentCycleStart: new Date(Date.now() - 31 * DAY_MS),
        currentCycleEnd: cycleEnd,
        nextInvoiceAt: cycleEnd,
        startsAt: new Date(Date.now() - 90 * DAY_MS),
      },
    });
    const invoices = () =>
      prisma.organizationInvoice.findMany({
        where: { organizationId: orgId },
        orderBy: { invoiceNumber: "asc" },
        select: { id: true, status: true, billingCycleEnd: true },
      });
    return {
      orgId,
      contract,
      subscriptionId: subscription.id,
      cycleEnd,
      invoices,
    };
  }

  it("is billed again for the same period once its draft is cancelled, and only once", async () => {
    const { orgId, cycleEnd, invoices } = await seedRenewal();
    await runGenerateSubscriptionInvoices({});
    const [draft] = await invoices();
    expect(draft.status).toBe("DRAFT");
    await addBengaluru(orgId);

    expect((await cancelDraft(orgId, draft.id)).status).toBe(200);
    await runGenerateSubscriptionInvoices({});
    await runGenerateSubscriptionInvoices({});

    expect(await invoices()).toEqual([
      expect.objectContaining({ id: draft.id, status: "CANCELLED" }),
      expect.objectContaining({ status: "ISSUED", billingCycleEnd: cycleEnd }),
    ]);
  });

  it("is not cancelled once a later period has been billed", async () => {
    const { orgId, subscriptionId, invoices } = await seedRenewal();
    await runGenerateSubscriptionInvoices({});
    const [draft] = await invoices();
    await prisma.billingSubscription.update({
      where: { id: subscriptionId },
      data: { currentCycleStart: new Date(Date.now() + 29 * DAY_MS) },
    });

    expect((await cancelDraft(orgId, draft.id)).status).toBe(409);
    expect(await invoices()).toEqual([
      expect.objectContaining({ id: draft.id, status: "DRAFT" }),
    ]);
  });

  it("is not cancelled once its contract was replaced, and the successor's subscription stays put", async () => {
    const { orgId, contract, subscriptionId, cycleEnd, invoices } =
      await seedRenewal();
    await runGenerateSubscriptionInvoices({});
    const [draft] = await invoices();
    await prisma.contract.update({
      where: { id: contract.id },
      data: { status: "EXPIRED" },
    });
    const successor = await prisma.contract.create({
      data: {
        organizationId: orgId,
        billingAccountId: contract.billingAccountId,
        status: "ACTIVE",
        effectiveFrom: cycleEnd,
      },
    });
    const periodEnd = new Date(cycleEnd.getTime() + 30 * DAY_MS);
    const renewed = {
      contractId: successor.id,
      flatFeePaise: 250_000,
      currentCycleStart: cycleEnd,
      currentCycleEnd: periodEnd,
      nextInvoiceAt: periodEnd,
    };
    await prisma.billingSubscription.update({
      where: { id: subscriptionId },
      data: renewed,
    });

    const refused = await cancelDraft(orgId, draft.id);

    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/contract has been replaced/);
    expect(
      await prisma.billingSubscription.findUnique({
        where: { id: subscriptionId },
      }),
    ).toMatchObject(renewed);
    expect(await invoices()).toEqual([
      expect.objectContaining({ id: draft.id, status: "DRAFT" }),
    ]);
  });

  it.each([
    ["terminated", { status: "TERMINATED" as const }],
    ["past its term", { effectiveTo: new Date(Date.now() - 60_000) }],
  ])(
    "is not cancelled once its contract is %s, and the period stays billed",
    async (_label, ended) => {
      const { orgId, contract, subscriptionId, invoices } = await seedRenewal();
      await runGenerateSubscriptionInvoices({});
      const [draft] = await invoices();
      const advanced = await prisma.billingSubscription.findUniqueOrThrow({
        where: { id: subscriptionId },
      });
      await prisma.contract.update({ where: { id: contract.id }, data: ended });

      const refused = await cancelDraft(orgId, draft.id);

      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toMatch(/has ended/);
      expect(
        await prisma.billingSubscription.findUniqueOrThrow({
          where: { id: subscriptionId },
        }),
      ).toMatchObject({
        currentCycleStart: advanced.currentCycleStart,
        nextInvoiceAt: advanced.nextInvoiceAt,
      });
      expect(await invoices()).toEqual([
        expect.objectContaining({ id: draft.id, status: "DRAFT" }),
      ]);
    },
  );
});

describe("a licence renewal whose terms change after the job reads them", () => {
  const DAY_MS = 86_400_000;

  async function seedDue(nextInvoiceAt: Date, status: "ACTIVE" | "TERMINATED") {
    const orgId = await seedOrg("IN", { gstStateCode: "29" });
    const { billingAccountId } = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { billingAccountId: true },
    });
    const contract = await prisma.contract.create({
      data: {
        organizationId: orgId,
        billingAccountId: billingAccountId!,
        status,
        effectiveFrom: new Date(Date.now() - 90 * DAY_MS),
      },
    });
    const subscription = await prisma.billingSubscription.create({
      data: {
        contractId: contract.id,
        billingAccountId: billingAccountId!,
        model: "FLAT_FEE",
        cycle: "MONTHLY",
        flatFeePaise: 100_000,
        currentCycleStart: new Date(nextInvoiceAt.getTime() - 30 * DAY_MS),
        currentCycleEnd: nextInvoiceAt,
        nextInvoiceAt,
        startsAt: new Date(Date.now() - 90 * DAY_MS),
      },
    });
    return { orgId, subscriptionId: subscription.id };
  }

  /** Runs `between` after the job's read of what is due (or of who to remind), before its claim. */
  function afterRead(
    reads: "due" | "reminders",
    between: () => Promise<unknown>,
  ) {
    const read = prisma.billingSubscription.findMany.bind(
      prisma.billingSubscription,
    );
    return vi
      .spyOn(prisma.billingSubscription, "findMany")
      .mockImplementation((async (args: Parameters<typeof read>[0]) => {
        const rows = await read(args);
        const remindersRead = args?.where?.renewalReminderSentAt !== undefined;
        if (remindersRead === (reads === "reminders")) await between();
        return rows;
      }) as unknown as typeof read);
  }

  afterEach(() => vi.restoreAllMocks());

  it("bills the new fee on the next run, not the fee it read", async () => {
    const { orgId, subscriptionId } = await seedDue(
      new Date(Date.now() - DAY_MS),
      "ACTIVE",
    );
    const spy = afterRead("due", () =>
      prisma.billingSubscription.update({
        where: { id: subscriptionId },
        data: { flatFeePaise: 250_000 },
      }),
    );
    // A money row is a result-extension proxy carrying an inspect symbol; compare its plain fields.
    const billed = async () =>
      toPlain(
        await prisma.organizationInvoice.findMany({
          where: { organizationId: orgId },
          select: { subtotalPaise: true },
        }),
      );

    await runGenerateSubscriptionInvoices({});
    expect(await billed()).toEqual([]);

    spy.mockRestore();
    await runGenerateSubscriptionInvoices({});
    expect(await billed()).toEqual([{ subtotalPaise: 250_000 }]);
  });

  it("bills nothing on an organisation suspended since the read", async () => {
    const { orgId } = await seedDue(new Date(Date.now() - DAY_MS), "ACTIVE");
    afterRead("due", () =>
      prisma.organization.update({
        where: { id: orgId },
        data: { status: "SUSPENDED" },
      }),
    );

    await runGenerateSubscriptionInvoices({});

    expect(
      await prisma.organizationInvoice.count({
        where: { organizationId: orgId },
      }),
    ).toBe(0);
  });

  it("leaves a reminder unsent when the fee it would state was changed since the read, and sends it on the next run", async () => {
    const { subscriptionId } = await seedDue(
      new Date(Date.now() + 3 * DAY_MS),
      "ACTIVE",
    );
    const spy = afterRead("reminders", () =>
      prisma.billingSubscription.update({
        where: { id: subscriptionId },
        data: { flatFeePaise: 250_000 },
      }),
    );
    const remindedAt = async () =>
      (
        await prisma.billingSubscription.findUniqueOrThrow({
          where: { id: subscriptionId },
          select: { renewalReminderSentAt: true },
        })
      ).renewalReminderSentAt;

    await runGenerateSubscriptionInvoices({});
    expect(await remindedAt()).toBeNull();

    spy.mockRestore();
    await runGenerateSubscriptionInvoices({});
    expect(await remindedAt()).not.toBeNull();
  });

  it("sends no renewal reminder for a terminated contract", async () => {
    const { subscriptionId } = await seedDue(
      new Date(Date.now() + 3 * DAY_MS),
      "TERMINATED",
    );

    await runGenerateSubscriptionInvoices({});
    expect(
      await prisma.billingSubscription.findUniqueOrThrow({
        where: { id: subscriptionId },
        select: { renewalReminderSentAt: true },
      }),
    ).toEqual({ renewalReminderSentAt: null });
  });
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

  async function seedMixedInvoice(zeroRatedCount = 1) {
    const { userId } = await seedLearner();
    const orgId = await seedOrg("US", SAN_FRANCISCO);
    const zeroRated: { id: string }[] = [];
    for (let i = 0; i < zeroRatedCount; i++) {
      zeroRated.push(
        await seedBooking(orgId, userId, 0, [
          { source: "INVOICE_ACCRUAL", amountPaise: 10_000 },
        ]),
      );
    }
    const taxed = await seedBooking(orgId, userId, 1_800, [
      { source: "INVOICE_ACCRUAL", amountPaise: 11_800 },
    ]);
    const { invoiceId } = await rollupOrgInvoiceAccruals({
      organizationId: orgId,
    });
    return { orgId, userId, invoiceId: invoiceId!, zeroRated, taxed };
  }

  const creditRefund = async (
    booking: { id: string },
    amountPaise: number,
    now?: Date,
  ) => {
    const refund = await seedRefund(booking.id, amountPaise);
    const { creditNoteId } = await prisma.$transaction((tx) =>
      mintRefundCreditNote(tx, {
        paymentId: booking.id,
        refundId: refund.id,
        amountPaise,
        reason: "refund",
        now,
      }),
    );
    return prisma.creditNote.findUniqueOrThrow({
      where: { id: creditNoteId! },
      select: { subtotalPaise: true, igstPaise: true, totalPaise: true },
    });
  };

  it("reverses each booking at its own rate, and a void reverses exactly the tax that is left", async () => {
    const s = await seedMixedInvoice();

    expect(await creditRefund(s.taxed, 1_180)).toMatchObject({
      subtotalPaise: 1_000,
      igstPaise: 180,
      totalPaise: 1_180,
    });
    expect(await creditRefund(s.zeroRated[0], 2_000)).toMatchObject({
      subtotalPaise: 2_000,
      igstPaise: 0,
      totalPaise: 2_000,
    });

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

  it("a commercial note takes no room from another booking, whatever the bookings' rates", async () => {
    const afterCutoff = new Date("2099-01-01T00:00:00Z");
    const s = await seedMixedInvoice(2);

    expect(await creditRefund(s.taxed, 11_800)).toMatchObject({
      totalPaise: 11_800,
    });
    for (const booking of s.zeroRated) {
      expect(await creditRefund(booking, 10_000, afterCutoff)).toMatchObject({
        totalPaise: 10_000,
      });
    }

    const t = await seedMixedInvoice(2);
    for (const booking of t.zeroRated) {
      await creditRefund(booking, 10_000, afterCutoff);
    }
    // A taxed booking's commercial note leaves its tax behind, half and half.
    for (const _half of [1, 2]) {
      expect(await creditRefund(t.taxed, 5_900, afterCutoff)).toMatchObject({
        subtotalPaise: 5_000,
        totalPaise: 5_000,
      });
    }
    const invoice = await prisma.organizationInvoice.findUniqueOrThrow({
      where: { id: t.invoiceId },
    });
    expect(
      await prisma.$transaction((tx) =>
        remainingOrgInvoiceCreditPaise(tx, invoice),
      ),
    ).toBe(0);
  });

  it("caps a credit at what is left of the booking, not of the whole invoice", async () => {
    const { orgId, userId, invoiceId, taxed } = await seedMixedInvoice();
    const side = await seedLapsedOverage(taxed, userId, orgId);
    await prisma.$transaction((tx) =>
      mintInvoiceRefundCreditNote(tx, {
        invoiceId,
        overageEventId: side.overageId,
        supplyPaymentId: taxed.id,
        untaxedPaise: 1_000,
        reason: "overage paid by the member",
      }),
    );
    expect(await creditRefund(taxed, 11_800)).toMatchObject({
      subtotalPaise: 9_000,
      igstPaise: 1_800,
      totalPaise: 10_800,
    });
  });
});
