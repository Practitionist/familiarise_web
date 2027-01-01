/**
 * The one writer of a licence fee invoice, for the renewal job and for the days
 * used before a contract is replaced or ended. The caller claims the period
 * first, in the same transaction, on the terms it priced (`licenceTermsAsRead`).
 */
import { addIstDays } from "@/lib/compliance/ist-period";
import {
  type BillingCycle,
  OrgInvoiceStatus,
  type Prisma,
  type SubscriptionModel,
} from "@prisma/client";

import { orgBuyerCountry } from "@/lib/compliance/gst";
import { lutNumberForSupply } from "@/lib/compliance/lut";
import {
  completeInvoiceIssue,
  type InvoiceCreditTaken,
} from "@/lib/payments/billing/invoice-credit";
import { generateOrgInvoiceNumber } from "@/lib/payments/billing/invoice-numbering";
import {
  buyerAddressComplete,
  orgInvoiceGst,
  snapshotInvoiceParties,
} from "@/lib/payments/billing/invoice-parties";
import { postInvoiceIssuedJournal } from "@/lib/payments/billing/org-invoice-journal";
import { drawCoveringPurchaseOrder } from "@/lib/payments/billing/purchase-order-draw";
import type { Tx } from "@/lib/prisma";

export interface LicenceTerms {
  contractId: string;
  model: SubscriptionModel;
  cycle: BillingCycle;
  flatFeePaise: number | null;
  ratePerSeatPaise: number | null;
  activeSeatCount: number;
  currentCycleStart: Date;
  currentCycleEnd: Date;
  /** The day of the month the periods count from. */
  startsAt: Date;
}

/** The terms an invoice or a reminder is priced from, as they were read. */
export function licenceTermsAsRead(
  sub: LicenceTerms,
): Prisma.BillingSubscriptionWhereInput {
  return {
    contractId: sub.contractId,
    model: sub.model,
    cycle: sub.cycle,
    flatFeePaise: sub.flatFeePaise,
    ratePerSeatPaise: sub.ratePerSeatPaise,
    activeSeatCount: sub.activeSeatCount,
    currentCycleStart: sub.currentCycleStart,
    currentCycleEnd: sub.currentCycleEnd,
  };
}

type FeeTerms = Pick<
  LicenceTerms,
  "model" | "flatFeePaise" | "ratePerSeatPaise" | "activeSeatCount"
>;

/** One whole period's fee before tax: the flat fee, or the rate for each person counted now. */
export const licenceFeePaise = (sub: FeeTerms): number =>
  sub.model === "FLAT_FEE"
    ? (sub.flatFeePaise ?? 0)
    : (sub.ratePerSeatPaise ?? 0) * sub.activeSeatCount;

/** Whether the licence has a fee, or a rate for each person, at all. */
export const hasLicencePrice = (
  sub: Omit<FeeTerms, "activeSeatCount">,
): boolean =>
  ((sub.model === "FLAT_FEE" ? sub.flatFeePaise : sub.ratePerSeatPaise) ?? 0) >
  0;

export interface LicenceLine {
  description: string;
  quantity: number;
  unitPricePaise: number;
}

/** The line that bills one whole period. */
export const wholePeriodLine = (sub: FeeTerms): LicenceLine =>
  sub.model === "FLAT_FEE"
    ? {
        description: "Enterprise license flat fee",
        quantity: 1,
        unitPricePaise: sub.flatFeePaise ?? 0,
      }
    : {
        description: `Per-seat license × ${sub.activeSeatCount} seats`,
        quantity: sub.activeSeatCount,
        unitPricePaise: sub.ratePerSeatPaise ?? 0,
      };

export interface MintedLicenceInvoice {
  invoiceId: string;
  invoiceNumber: string;
  totalPaise: number;
  dueDate: Date;
  /** Why it waits as a draft for the platform to issue; null once issued. */
  heldFor: "po" | "address" | null;
  /** What unused credit paid of it at issue; null while it is a draft. */
  credit: InvoiceCreditTaken | null;
}

export async function mintLicenceInvoice(
  tx: Tx,
  args: {
    org: {
      id: string;
      slug: string;
      invoiceNumberPrefix: string | null;
      requiresPO: boolean;
      dataResidencyRegion: string;
    };
    billingAccountId: string;
    contractId: string;
    paymentTermsDays: number;
    lines: LicenceLine[];
    cycleStart: Date;
    cycleEnd: Date;
    supplierStateCode: string;
    /** Told the number as soon as it is reserved, for a caller that names it when the write fails. */
    onNumber?: (invoiceNumber: string) => void;
  },
): Promise<MintedLicenceInvoice> {
  const { org } = args;
  // One read of the buyer for the tax heads and the copy on the invoice.
  const parties = await snapshotInvoiceParties(tx, org.id);
  // The GST, the LUT, the number's fiscal year and the issue date are judged at
  // this instant; the caller's own clock can be on the other side of midnight.
  const issuedAt = new Date();
  const dueDate = addIstDays(issuedAt, args.paymentTermsDays);

  // Per-org sequential number — atomic counter reservation.
  const { invoiceNumber, fiscalYear } = await generateOrgInvoiceNumber(
    tx,
    {
      id: org.id,
      slug: org.slug,
      invoiceNumberPrefix: org.invoiceNumberPrefix,
    },
    issuedAt,
  );
  args.onNumber?.(invoiceNumber);

  const gst = orgInvoiceGst({
    subtotalPaise: args.lines.reduce(
      (sum, line) => sum + line.quantity * line.unitPricePaise,
      0,
    ),
    parties,
    org,
    supplierStateCode: args.supplierStateCode,
    now: issuedAt,
  });

  // An org that requires a PO gets a DRAFT for an admin to issue with one.
  const purchaseOrderId = org.requiresPO
    ? await drawCoveringPurchaseOrder(tx, {
        organizationId: org.id,
        amountPaise: gst.totalPaise,
        now: issuedAt,
      })
    : null;
  const poCovered = !org.requiresPO || purchaseOrderId !== null;
  const buyerCountry = orgBuyerCountry(org);
  const issue = poCovered && buyerAddressComplete(parties, buyerCountry);

  const invoice = await tx.organizationInvoice.create({
    data: {
      billingAccountId: args.billingAccountId,
      organizationId: org.id,
      contractId: args.contractId,
      purchaseOrderId,
      invoiceNumber,
      fiscalYear,
      status: issue ? OrgInvoiceStatus.ISSUED : OrgInvoiceStatus.DRAFT,
      subtotalPaise: gst.subtotalPaise,
      igstPaise: gst.igstPaise,
      cgstPaise: gst.cgstPaise,
      sgstPaise: gst.sgstPaise,
      totalPaise: gst.totalPaise,
      hsnCode: gst.hsnCode,
      // B2B place of supply is the buyer's state, or 96 for an export; an unknown
      // state stays unknown, and the issue splits the heads once it exists.
      placeOfSupply:
        buyerCountry !== "IN" || parties.buyerStateCode
          ? gst.placeOfSupply
          : null,
      isReverseCharge: gst.reverseCharge,
      lutNumber: lutNumberForSupply(gst.reason, issuedAt),
      ...parties,
      lineItems: {
        create: args.lines.map((line, position) => ({ position, ...line })),
      },
      issuedAt: issue ? issuedAt : null,
      dueDate,
      billingCycleStart: args.cycleStart,
      billingCycleEnd: args.cycleEnd,
      autoGenerated: true,
    },
  });
  const minted = {
    invoiceId: invoice.id,
    invoiceNumber,
    totalPaise: gst.totalPaise,
    dueDate,
  };
  if (!issue) {
    return { ...minted, heldFor: poCovered ? "address" : "po", credit: null };
  }
  // A licence fee is billed once, so its GST is booked here and nowhere else.
  await postInvoiceIssuedJournal(tx, invoice.id);
  const credit = await completeInvoiceIssue(tx, org.id, {
    ...minted,
    purchaseOrderId,
    contractId: args.contractId,
  });
  return { ...minted, heldFor: null, credit };
}
