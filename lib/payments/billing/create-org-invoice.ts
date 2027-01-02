import type { Prisma } from "@prisma/client";
import { z } from "zod";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { orgBuyerCountry } from "@/lib/compliance/gst";
import { istDayStart } from "@/lib/compliance/ist-period";
import { numericStateCode } from "@/lib/compliance/state-codes";
import { lutNumberForSupply } from "@/lib/compliance/lut";
import { AUDIT_ACTIONS } from "@/lib/enterprise/audit-actions";
import {
  completeInvoiceIssue,
  type InvoiceCreditTaken,
} from "@/lib/payments/billing/invoice-credit";
import { attemptSettledInvoiceNotices } from "@/lib/payments/billing/org-invoice-settlement";
import { notifyOrgInvoiceIssued } from "@/lib/novu/org-workflows";
import { sendOrgBillingEmail } from "@/lib/email/senders/money";
import { reportSentryError } from "@/lib/observability/report";
import prisma, { type Tx } from "@/lib/prisma";
import {
  supplierStateCode,
  SupplierStateMismatchError,
} from "@/lib/payments/billing/consumer-invoice";
import {
  generateOrgInvoiceNumber,
  indianFiscalYear,
  numberForNewInvoice,
} from "@/lib/payments/billing/invoice-numbering";
import {
  hasTestNumber,
  isTestDocumentAt,
} from "@/lib/payments/billing/test-documents";
import { isPracticePayment } from "@/lib/payments/go-live";
import { isDraftNumber } from "@/lib/payments/billing/draft-number";
import { postInvoiceIssuedJournal } from "@/lib/payments/billing/org-invoice-journal";
import { transitionOrgInvoice } from "@/lib/enterprise/transitions";
import { assertDraftEqualsBookings } from "@/lib/payments/billing/invoice-bookings-release";
import {
  drawCoveringPurchaseOrder,
  drawPurchaseOrder,
} from "@/lib/payments/billing/purchase-order-draw";
import {
  getPlatformSupplier,
  isPlatformGstRegistered,
} from "@/lib/pdf/supplier";
import {
  assertIssuableParties,
  INVOICE_PARTIES_ORG_SELECT,
  invoiceParties,
  orgInvoiceGst,
  type InvoiceParties,
  snapshotInvoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import {
  GST_REGISTRATION_REQUIRED,
  GST_INVOICE_REGISTRATION_MESSAGE,
} from "@/lib/payments/tax/gst-regime";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

const DAY_MS = 24 * 60 * 60 * 1000;

const LineItemSchema = z.object({
  description: z.string().min(1).max(500),
  quantity: z.coerce.number().int().min(1).max(100_000),
  // Paise; ₹10 crore per unit.
  unitPrice: z.coerce.number().int().min(0).max(10_000_000_000),
});

export const CreateOrgInvoiceSchema = z
  .object({
    purchaseOrderId: z.string().min(1).nullable().optional(),
    contractId: z.string().min(1).nullable().optional(),
    items: z.array(LineItemSchema).min(1),
    // Caller-provided so the composer can render NET-30 or NET-60 per contract terms.
    dueDate: z.coerce.date(),
    billingCycleStart: z.coerce.date().nullable().optional(),
    billingCycleEnd: z.coerce.date().nullable().optional(),
    // A DRAFT invoice isn't billed; some callers review before issuing.
    issueImmediately: z.boolean().default(false),
  })
  .strict();

export type CreateOrgInvoiceInput = z.infer<typeof CreateOrgInvoiceSchema>;

/** Refuses a PO the org's invoice may not draw on: foreign or not ACTIVE. */
async function assertInvoiceablePurchaseOrder(
  tx: Tx,
  args: { orgId: string; purchaseOrderId: string },
): Promise<void> {
  const po = await tx.purchaseOrder.findUnique({
    where: { id: args.purchaseOrderId },
    select: { organizationId: true, status: true },
  });
  if (po?.organizationId !== args.orgId) {
    throw new OpsRefusal(
      "PO_FOREIGN",
      "PurchaseOrder does not belong to this organization",
      400,
    );
  }
  if (po.status !== "ACTIVE") {
    throw new OpsRefusal(
      "PO_NOT_ACTIVE",
      `PurchaseOrder is ${po.status}; only ACTIVE POs can be invoiced against`,
    );
  }
}

/**
 * Holds a licence organisation's billing clock while an invoice that names the
 * days it covers is written, so the licence jobs read it, and refuses days
 * already invoiced.
 */
async function claimLicenceDays(
  tx: Tx,
  billingAccountId: string,
  input: CreateOrgInvoiceInput,
): Promise<void> {
  const { contractId, billingCycleStart, billingCycleEnd } = input;
  if (!contractId || !billingCycleStart || !billingCycleEnd) return;
  if (istDayStart(billingCycleEnd) <= istDayStart(billingCycleStart)) {
    throw new OpsRefusal(
      "LICENCE_DAYS_OUT_OF_ORDER",
      "The last licence day can’t be before the first.",
      400,
    );
  }
  const held = await tx.billingSubscription.updateMany({
    where: { billingAccountId },
    data: { updatedAt: new Date() },
  });
  if (held.count === 0) return;
  const overlapping = await tx.organizationInvoice.count({
    where: {
      billingAccountId,
      contractId: { not: null },
      status: { notIn: ["VOID", "CANCELLED"] },
      // India days on both sides: an end is not one of its days, and a stored
      // one may fall partway through the day a licence closed.
      billingCycleStart: { lt: istDayStart(billingCycleEnd) },
      billingCycleEnd: {
        gte: new Date(istDayStart(billingCycleStart).getTime() + DAY_MS),
      },
    },
  });
  if (overlapping > 0) {
    throw new OpsRefusal(
      "LICENCE_DAYS_ALREADY_INVOICED",
      "Some of these licence days are already on an invoice. Choose days that aren’t, or cancel that draft first.",
    );
  }
}

/**
 * Manually raise an org invoice inside `tx`. Refusals throw `OpsRefusal`
 * with the HTTP status and code each caller answers with.
 */
export async function createOrgInvoice(
  tx: Tx,
  args: {
    orgId: string;
    actorOrgMembershipId: string;
    input: CreateOrgInvoiceInput;
  },
) {
  const { orgId, actorOrgMembershipId, input } = args;

  const org = await tx.organization.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      name: true,
      slug: true,
      taxInfo: {
        select: {
          ...INVOICE_PARTIES_ORG_SELECT.taxInfo.select,
          hsnDefault: true,
        },
      },
      dataResidencyRegion: true,
      billingAccountId: true,
      invoiceNumberPrefix: true,
      requiresPO: true,
    },
  });
  if (!org?.billingAccountId) {
    throw new OpsRefusal(
      "NO_BILLING_ACCOUNT",
      "Organization does not have a BillingAccount",
      404,
    );
  }
  const billingAccountId = org.billingAccountId;
  if (org.requiresPO && !input.purchaseOrderId) {
    throw new OpsRefusal(
      "PO_REQUIRED",
      "This organisation needs a purchase order on every invoice. Choose an active purchase order and try again.",
    );
  }
  // A domestic B2B invoice needs the buyer's declared GST state for its place of supply.
  const buyerStateCode = org.taxInfo?.gstStateCode ?? null;
  if (org.dataResidencyRegion === "IN" && !buyerStateCode) {
    throw new OpsRefusal(
      "GST_STATE_REQUIRED",
      "Add your organisation's GST state in billing settings before raising an invoice.",
    );
  }

  if (input.purchaseOrderId) {
    await assertInvoiceablePurchaseOrder(tx, {
      orgId,
      purchaseOrderId: input.purchaseOrderId,
    });
  }
  if (input.contractId) {
    const contract = await tx.contract.findUnique({
      where: { id: input.contractId },
      select: { organizationId: true },
    });
    if (!contract || contract.organizationId !== orgId) {
      throw new OpsRefusal(
        "CONTRACT_FOREIGN",
        "Contract does not belong to this organization",
        400,
      );
    }
  }

  await claimLicenceDays(tx, billingAccountId, input);

  const subtotal = input.items.reduce(
    (sum, item) => sum + item.quantity * item.unitPrice,
    0,
  );

  // GSTIN-first supplier state, fail-closed on a mismatch: an ambiguous state
  // would put IGST on an intra-state supply.
  let supplierState: string;
  try {
    supplierState = supplierStateCode();
  } catch (err) {
    if (!(err instanceof SupplierStateMismatchError)) throw err;
    // The mismatch names the GSTIN and registered state: ops detail, not caller copy.
    reportSentryError(err, { subsystem: "billing", op: "createOrgInvoice" });
    throw new OpsRefusal(
      "INVOICE_SERVICE_UNAVAILABLE",
      "Invoice service is temporarily unavailable.",
      503,
    );
  }
  // An unregistered supplier issues no GST invoice.
  if (!isPlatformGstRegistered()) {
    throw new OpsRefusal(
      GST_REGISTRATION_REQUIRED,
      GST_INVOICE_REGISTRATION_MESSAGE,
      403,
    );
  }
  // A draft carries what the organisation has now; issuing needs every particular.
  const parties = invoiceParties(org, getPlatformSupplier());
  if (input.issueImmediately) {
    assertIssuableParties(parties, orgBuyerCountry(org));
  }
  const issuedAt = new Date();
  const gst = orgInvoiceGst({
    subtotalPaise: subtotal,
    parties,
    org,
    supplierStateCode: supplierState,
    hsnCode: org.taxInfo?.hsnDefault,
    now: issuedAt,
  });
  if (
    !Number.isSafeInteger(subtotal) ||
    !Number.isSafeInteger(gst.totalPaise)
  ) {
    throw new OpsRefusal(
      "INVOICE_AMOUNT_TOO_LARGE",
      "The invoice total is too large. Split it into smaller invoices.",
      400,
    );
  }

  // A draft only names its purchase order; the issue draws it.
  if (input.purchaseOrderId && input.issueImmediately) {
    const drawn = await drawPurchaseOrder(tx, {
      purchaseOrderId: input.purchaseOrderId,
      organizationId: orgId,
      amountPaise: gst.totalPaise,
      now: issuedAt,
    });
    if (!drawn) {
      throw new OpsRefusal(
        "PO_BALANCE_EXCEEDED",
        "PurchaseOrder balance insufficient or no longer ACTIVE",
      );
    }
  }

  const { invoiceNumber, fiscalYear } = await numberForNewInvoice(
    tx,
    {
      id: org.id,
      slug: org.slug,
      invoiceNumberPrefix: org.invoiceNumberPrefix,
    },
    { issue: input.issueImmediately, at: issuedAt },
  );

  const created = await tx.organizationInvoice.create({
    data: {
      billingAccountId,
      organizationId: orgId,
      purchaseOrderId: input.purchaseOrderId ?? null,
      contractId: input.contractId ?? null,
      invoiceNumber,
      fiscalYear,
      status: input.issueImmediately ? "ISSUED" : "DRAFT",
      subtotalPaise: gst.subtotalPaise,
      igstPaise: gst.igstPaise,
      cgstPaise: gst.cgstPaise,
      sgstPaise: gst.sgstPaise,
      totalPaise: gst.totalPaise,
      hsnCode: gst.hsnCode,
      placeOfSupply: gst.placeOfSupply,
      isReverseCharge: gst.reverseCharge,
      ...parties,
      lutNumber: lutNumberForSupply(gst.reason, issuedAt),
      irpStatus: "PENDING",
      autoGenerated: false,
      issuedAt: input.issueImmediately ? issuedAt : null,
      dueDate: input.dueDate,
      billingCycleStart: input.billingCycleStart ?? null,
      billingCycleEnd: input.billingCycleEnd ?? null,
      lineItems: {
        create: input.items.map((item, idx) => ({
          position: idx,
          description: item.description,
          quantity: item.quantity,
          unitPricePaise: item.unitPrice,
        })),
      },
    },
  });

  if (input.issueImmediately) {
    await postInvoiceIssuedJournal(tx, created.id);
  }

  await tx.orgAuditLog.create({
    data: {
      organizationId: orgId,
      actorOrgMembershipId,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_GENERATED,
      description: input.issueImmediately
        ? `Issued invoice ${invoiceNumber}`
        : "Drafted an invoice",
      details: {
        invoiceId: created.id,
        invoiceNumber,
        totalPaise: created.totalPaise,
        status: created.status,
        placeOfSupply: created.placeOfSupply,
      },
    },
  });

  // Integrators only see invoices they must act on; a DRAFT fires when it is issued.
  if (!input.issueImmediately) {
    return { invoice: created, orgName: org.name, credit: null };
  }
  const credit = await completeInvoiceIssue(tx, orgId, {
    invoiceId: created.id,
    invoiceNumber: created.invoiceNumber,
    totalPaise: created.totalPaise,
    dueDate: created.dueDate,
    purchaseOrderId: created.purchaseOrderId,
    contractId: created.contractId,
  });
  const invoice = credit.settled
    ? await tx.organizationInvoice.findUniqueOrThrow({
        where: { id: created.id },
      })
    : created;
  return { invoice, orgName: org.name, credit };
}

export type CreatedOrgInvoice = Awaited<ReturnType<typeof createOrgInvoice>>;

/** After commit: tell the org's OWNERs an invoice was issued on creation. Run via `scheduleAfter`. */
export async function notifyCreatedOrgInvoice(
  origin: string,
  orgId: string,
  created: CreatedOrgInvoice,
  input: CreateOrgInvoiceInput,
): Promise<void> {
  if (!created.credit) return;
  await notifyIssuedOrgInvoice(origin, orgId, {
    invoiceId: created.invoice.id,
    invoiceNumber: created.invoice.invoiceNumber,
    totalPaise: created.invoice.totalPaise,
    dueDate: input.dueDate,
    orgName: created.orgName,
    credit: created.credit,
  });
}

export interface IssuedOrgInvoiceNotice {
  invoiceId: string;
  invoiceNumber: string;
  totalPaise: number;
  dueDate: Date;
  orgName: string;
  /** What unused credit of earlier invoices paid of it at issue. */
  credit: InvoiceCreditTaken;
}

/** After commit: the owners' invoice-issued bell and email, and the paid ones when credit covered it. Never throws. */
export async function notifyIssuedOrgInvoice(
  origin: string,
  orgId: string,
  notice: IssuedOrgInvoiceNotice,
): Promise<void> {
  try {
    const dashboardUrl = `${origin}/dashboard/organization/${orgId}/billing/invoices/${notice.invoiceId}`;
    const ownerRows = await prisma.orgMembership.findMany({
      where: { organizationId: orgId, status: "ACTIVE", role: "OWNER" },
      select: { userId: true },
    });
    await Promise.all([
      Promise.resolve(
        notifyOrgInvoiceIssued(orgId, {
          invoiceNumber: notice.invoiceNumber,
          orgName: notice.orgName,
          totalPaise: notice.totalPaise,
          creditPaise: notice.credit.creditPaise,
          toPayPaise: notice.credit.toPayPaise,
          currency: SETTLEMENT_CURRENCY,
          dueDate: notice.dueDate.toISOString(),
          dashboardUrl,
          pdfUrl: `${origin}/api/organizations/${orgId}/billing-account/invoices/${notice.invoiceId}/pdf`,
        }),
      ).catch((err) => {
        console.error("[org-invoice] notifyOrgInvoiceIssued failed:", err);
        return [];
      }),
      Promise.resolve(
        sendOrgBillingEmail({
          recipientUserIds: ownerRows.map((r) => r.userId),
          organizationId: orgId,
          orgName: notice.orgName,
          kind: "INVOICE_ISSUED",
          amountPaise: notice.totalPaise,
          creditTaken: notice.credit.taken,
          owedPaise: notice.credit.toPayPaise,
          currency: SETTLEMENT_CURRENCY,
          invoiceId: notice.invoiceId,
          invoiceNumber: notice.invoiceNumber,
          dueDate: notice.dueDate,
          dashboardUrl,
        }),
      ).catch((err) => {
        console.error("[org-invoice] sendOrgBillingEmail failed:", err);
      }),
      notice.credit.settled &&
        attemptSettledInvoiceNotices(notice.credit.settled),
    ]);
  } catch (notifyErr) {
    console.error("[org-invoice] post-commit notify failed:", notifyErr);
  }
}

/**
 * The tax heads a draft issues with, checked against the issue-day parties:
 * intra-state is CGST plus SGST, inter-state IGST, an export zero-rated only
 * under a LUT valid at `now`. A draft raised before the buyer had a GST state
 * carries no place of supply and is split now; a draft whose reviewed heads
 * no longer hold is refused.
 */
function issueDayTaxHeads(
  draft: {
    placeOfSupply: string | null;
    subtotalPaise: number;
    igstPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    totalPaise: number;
    hsnCode: string;
    /** The lines that bill a booking; a manual or licence invoice has none. */
    lineItems: { payment: { taxAmountPaise: number } | null }[];
  },
  parties: InvoiceParties,
  org: { dataResidencyRegion: string },
  now: Date,
): Pick<
  Prisma.OrganizationInvoiceUncheckedUpdateManyInput,
  "placeOfSupply" | "igstPaise" | "cgstPaise" | "sgstPaise" | "lutNumber"
> {
  const expected = orgInvoiceGst({
    subtotalPaise: draft.subtotalPaise,
    taxPaise: draft.igstPaise + draft.cgstPaise + draft.sgstPaise,
    parties,
    org,
    supplierStateCode: parties.supplierStateCode,
    hsnCode: draft.hsnCode,
    now,
  });
  // One zero-rated booking puts the whole draft under the LUT, even beside
  // bookings that paid IGST.
  const zeroRated =
    expected.reason === "ZERO_RATED_EXPORT" ||
    expected.reason === "EXPORT_LUT_LAPSED" ||
    (orgBuyerCountry(org) !== "IN" &&
      draft.lineItems.some((l) => l.payment?.taxAmountPaise === 0));
  const lutNumber = zeroRated
    ? lutNumberForSupply("ZERO_RATED_EXPORT", now)
    : null;
  if (zeroRated && lutNumber === null) {
    throw new OpsRefusal(
      "INVOICE_LUT_NOT_VALID",
      "This draft was zero-rated under a LUT that is not valid today. Issue it once a LUT is in force.",
    );
  }
  // A booking's IGST was posted when it was priced, so a draft that bills bookings keeps it.
  if (
    expected.reason === "EXPORT_IGST_CHARGED" &&
    draft.lineItems.length === 0
  ) {
    throw new OpsRefusal(
      "INVOICE_LUT_NOW_IN_FORCE",
      "This draft charges IGST on an export, but a LUT is in force today, so the supply is zero-rated. Cancel the draft and raise a new invoice.",
    );
  }
  const sameHeads =
    expected.totalPaise === draft.totalPaise &&
    expected.igstPaise === draft.igstPaise &&
    expected.cgstPaise === draft.cgstPaise &&
    expected.sgstPaise === draft.sgstPaise;
  if (orgBuyerCountry(org) !== "IN") {
    if (sameHeads) {
      return { placeOfSupply: expected.placeOfSupply, lutNumber };
    }
  } else if (
    sameHeads &&
    numericStateCode(null, draft.placeOfSupply) === expected.placeOfSupply
  ) {
    return { lutNumber };
  } else if (
    draft.placeOfSupply === null &&
    expected.totalPaise === draft.totalPaise
  ) {
    return {
      placeOfSupply: expected.placeOfSupply,
      igstPaise: expected.igstPaise,
      cgstPaise: expected.cgstPaise,
      sgstPaise: expected.sgstPaise,
      lutNumber,
    };
  }
  throw new OpsRefusal(
    "INVOICE_BUYER_STATE_CHANGED",
    "The tax on this draft no longer matches the organisation's GST state. Cancel the draft and raise a new invoice.",
  );
}

/** Once sales are real, a draft that bills a test booking can't be issued. */
function assertBillsNoTestBooking(
  lineItems: {
    payment: { capturedAt: Date | null; createdAt: Date } | null;
  }[],
  issuedAt: Date,
): void {
  if (isTestDocumentAt(issuedAt)) return;
  if (lineItems.some((l) => l.payment && isPracticePayment(l.payment))) {
    throw new OpsRefusal(
      "INVOICE_BILLS_TEST_BOOKINGS",
      "This draft bills test bookings from before we took real payments, so it can’t be issued. Cancel it.",
    );
  }
}

/**
 * The number a draft takes at issue, or null when it keeps its own: one made while drafts took a number keeps it, unless
 * that is from an earlier financial year, or is a test number and sales are real now.
 */
async function renumberAtIssue(
  tx: Tx,
  draft: { invoiceNumber: string; fiscalYear: number },
  org: { id: string; slug: string; invoiceNumberPrefix: string | null },
  issuedAt: Date,
): Promise<{ invoiceNumber: string; fiscalYear: number } | null> {
  const unnumbered = isDraftNumber(draft.invoiceNumber);
  if (isTestDocumentAt(issuedAt)) {
    return unnumbered ? generateOrgInvoiceNumber(tx, org, issuedAt) : null;
  }
  return unnumbered ||
    hasTestNumber(draft.invoiceNumber) ||
    draft.fiscalYear !== indianFiscalYear(issuedAt)
    ? generateOrgInvoiceNumber(tx, org, issuedAt)
    : null;
}

/**
 * Draws the oldest purchase order that covers a draft a job made, as the job would have at once: for a bill of bookings
 * always, for a licence only when the organisation needs an order. Null when none is drawn.
 */
async function drawForJobDraft(
  tx: Tx,
  organizationId: string,
  draft: {
    autoGenerated: boolean;
    contractId: string | null;
    totalPaise: number;
    organization: { requiresPO: boolean };
  },
  now: Date,
): Promise<string | null> {
  const draws =
    draft.autoGenerated && (!draft.contractId || draft.organization.requiresPO);
  return draws
    ? drawCoveringPurchaseOrder(tx, {
        organizationId,
        amountPaise: draft.totalPaise,
        now,
      })
    : null;
}

/**
 * Issue a DRAFT org invoice: it takes its number and draws its purchase order
 * now, the one given, else the one it names. An org that requires one must have
 * one. The due date keeps the draft's payment terms, counted from now.
 */
export async function issueDraftOrgInvoice(
  tx: Tx,
  args: {
    orgId: string;
    invoiceId: string;
    purchaseOrderId: string | null;
    actorOrgMembershipId: string;
  },
): Promise<IssuedOrgInvoiceNotice & { purchaseOrderId: string | null }> {
  const { orgId, invoiceId } = args;
  const invoice = await tx.organizationInvoice.findFirst({
    where: { id: invoiceId, organizationId: orgId },
    select: {
      id: true,
      status: true,
      invoiceNumber: true,
      fiscalYear: true,
      totalPaise: true,
      purchaseOrderId: true,
      autoGenerated: true,
      dueDate: true,
      createdAt: true,
      contractId: true,
      placeOfSupply: true,
      subtotalPaise: true,
      igstPaise: true,
      cgstPaise: true,
      sgstPaise: true,
      hsnCode: true,
      lineItems: {
        where: { paymentId: { not: null } },
        select: {
          payment: {
            select: { taxAmountPaise: true, capturedAt: true, createdAt: true },
          },
        },
      },
      organization: {
        select: {
          name: true,
          slug: true,
          invoiceNumberPrefix: true,
          requiresPO: true,
          dataResidencyRegion: true,
        },
      },
    },
  });
  if (!invoice) {
    throw new OpsRefusal(
      "INVOICE_NOT_FOUND",
      "No such invoice for this organisation.",
      404,
    );
  }
  if (invoice.status !== "DRAFT") {
    throw new OpsRefusal(
      "INVOICE_NOT_DRAFT",
      `Only a draft invoice can be issued; this one is ${invoice.status}.`,
    );
  }
  await assertDraftEqualsBookings(tx, invoiceId);
  const issuedAt = new Date();
  // A draft made while drafts drew their purchase order has drawn it.
  const drawn = isDraftNumber(invoice.invoiceNumber)
    ? null
    : invoice.purchaseOrderId;
  if (drawn && args.purchaseOrderId && args.purchaseOrderId !== drawn) {
    throw new OpsRefusal(
      "PO_ALREADY_DRAWN",
      "This draft already draws on another purchase order.",
    );
  }
  const toDraw = drawn
    ? null
    : (args.purchaseOrderId ?? invoice.purchaseOrderId);
  const purchaseOrderId =
    drawn ?? toDraw ?? (await drawForJobDraft(tx, orgId, invoice, issuedAt));
  if (invoice.organization.requiresPO && !purchaseOrderId) {
    throw new OpsRefusal(
      "PO_REQUIRED",
      "This organisation needs a purchase order on every invoice. Choose an active purchase order and try again.",
    );
  }

  const parties = await snapshotInvoiceParties(tx, orgId);
  assertIssuableParties(parties, orgBuyerCountry(invoice.organization));
  assertBillsNoTestBooking(invoice.lineItems, issuedAt);
  const taxHeads = issueDayTaxHeads(
    invoice,
    parties,
    invoice.organization,
    issuedAt,
  );
  if (toDraw) {
    await assertInvoiceablePurchaseOrder(tx, {
      orgId,
      purchaseOrderId: toDraw,
    });
    const covered = await drawPurchaseOrder(tx, {
      purchaseOrderId: toDraw,
      organizationId: orgId,
      amountPaise: invoice.totalPaise,
      now: issuedAt,
    });
    if (!covered) {
      throw new OpsRefusal(
        "PO_BALANCE_EXCEEDED",
        "PurchaseOrder balance insufficient or no longer ACTIVE",
      );
    }
  }

  const renumbered = await renumberAtIssue(
    tx,
    invoice,
    {
      id: orgId,
      slug: invoice.organization.slug,
      invoiceNumberPrefix: invoice.organization.invoiceNumberPrefix,
    },
    issuedAt,
  );
  const invoiceNumber = renumbered?.invoiceNumber ?? invoice.invoiceNumber;

  const dueDate = new Date(
    issuedAt.getTime() +
      Math.max(0, invoice.dueDate.getTime() - invoice.createdAt.getTime()),
  );
  await transitionOrgInvoice(tx, {
    where: { id: invoiceId, organizationId: orgId },
    to: "ISSUED",
    data: {
      issuedAt,
      dueDate,
      purchaseOrderId,
      ...parties,
      ...taxHeads,
      // A PDF made of the draft carries the old number.
      ...(renumbered
        ? {
            invoiceNumber,
            fiscalYear: renumbered.fiscalYear,
            pdfStoragePath: null,
            pdfGeneratedAt: null,
          }
        : {}),
    },
    audit: {
      organizationId: orgId,
      actorOrgMembershipId: args.actorOrgMembershipId,
      category: "INVOICE",
      action: AUDIT_ACTIONS.INVOICE.INVOICE_ISSUED,
      description:
        renumbered && !isDraftNumber(invoice.invoiceNumber)
          ? `Issued draft invoice ${invoice.invoiceNumber} as ${invoiceNumber}, numbered when it was issued`
          : `Issued invoice ${invoiceNumber} from its draft`,
      details: {
        invoiceId,
        purchaseOrderId,
        ...(renumbered ? { draftInvoiceNumber: invoice.invoiceNumber } : {}),
      },
    },
  });
  await postInvoiceIssuedJournal(tx, invoiceId);
  const credit = await completeInvoiceIssue(tx, orgId, {
    invoiceId,
    invoiceNumber,
    totalPaise: invoice.totalPaise,
    dueDate,
    purchaseOrderId,
    contractId: invoice.contractId,
  });
  return {
    invoiceId,
    invoiceNumber,
    totalPaise: invoice.totalPaise,
    dueDate,
    orgName: invoice.organization.name,
    purchaseOrderId,
    credit,
  };
}
