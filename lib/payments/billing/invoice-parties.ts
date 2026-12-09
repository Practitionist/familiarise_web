/**
 * The two parties an organisation invoice names (CGST Rule 46): the buyer from
 * the organisation's tax row and the supplier from the platform identity, read
 * once and copied onto the invoice when it is issued. Every reader prints the
 * copy, so an issued invoice never changes after the organisation edits itself.
 */
import type { Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { REGISTERED_OFFICE } from "@/lib/company";
import { deriveGstBreakdown, type GstBreakdown } from "@/lib/compliance/gst";
import { numericStateCode } from "@/lib/compliance/state-codes";
import { getPlatformSupplier, type PlatformSupplier } from "@/lib/pdf/supplier";
import type { Tx } from "@/lib/prisma";
import {
  GST_INVOICE_REGISTRATION_MESSAGE,
  GST_REGISTRATION_REQUIRED,
} from "@/lib/payments/tax/gst-regime";

export const INVOICE_PARTIES_ORG_SELECT = {
  name: true,
  taxInfo: {
    select: {
      legalName: true,
      gstin: true,
      gstStateCode: true,
      registeredAddressLine1: true,
      registeredAddressLine2: true,
      registeredCity: true,
      registeredPincode: true,
    },
  },
} satisfies Prisma.OrganizationSelect;

export type InvoicePartiesOrg = Prisma.OrganizationGetPayload<{
  select: typeof INVOICE_PARTIES_ORG_SELECT;
}>;

/** The eleven OrganizationInvoice columns that name the parties. */
export interface InvoiceParties {
  buyerGstin: string | null;
  buyerLegalName: string | null;
  buyerAddressLine1: string | null;
  buyerAddressLine2: string | null;
  buyerCity: string | null;
  buyerPincode: string | null;
  buyerStateCode: string | null;
  supplierName: string | null;
  supplierGstin: string | null;
  supplierAddress: string | null;
  supplierStateCode: string | null;
}

export const ORG_ADDRESS_REQUIRED = "ORG_ADDRESS_REQUIRED";
export const ORG_ADDRESS_REQUIRED_MESSAGE =
  "Add your organisation's registered address (line 1, city and PIN code) in billing settings before an invoice can be issued.";

/** PURE. The parties as `org` and `supplier` stand now; the legal name falls back to the trade name. */
export function invoiceParties(
  org: InvoicePartiesOrg,
  supplier: PlatformSupplier | null,
): InvoiceParties {
  const tax = org.taxInfo;
  return {
    buyerGstin: tax?.gstin ?? null,
    buyerLegalName: tax?.legalName?.trim() || org.name,
    buyerAddressLine1: tax?.registeredAddressLine1 ?? null,
    buyerAddressLine2: tax?.registeredAddressLine2 ?? null,
    buyerCity: tax?.registeredCity ?? null,
    buyerPincode: tax?.registeredPincode ?? null,
    buyerStateCode: numericStateCode(tax?.gstin, tax?.gstStateCode),
    supplierName: supplier?.name ?? null,
    supplierGstin: supplier?.gstin ?? null,
    supplierAddress: supplier?.address ?? null,
    // getPlatformSupplier() only returns a GSTIN from the registered office's state.
    supplierStateCode: supplier
      ? (numericStateCode(supplier.gstin, null) ?? REGISTERED_OFFICE.stateCode)
      : null,
  };
}

/** PURE. True when the buyer has the address an issued invoice must print. */
export function buyerAddressComplete(parties: InvoiceParties): boolean {
  return Boolean(
    parties.buyerAddressLine1 &&
    parties.buyerCity &&
    parties.buyerPincode &&
    parties.buyerStateCode,
  );
}

/**
 * Refuses to issue without every party particular; mirrors the CHECK
 * `organization_invoice_parties_complete`, so the caller answers a refusal
 * instead of a constraint error.
 */
export function assertIssuableParties(parties: InvoiceParties): void {
  if (!buyerAddressComplete(parties)) {
    throw new OpsRefusal(ORG_ADDRESS_REQUIRED, ORG_ADDRESS_REQUIRED_MESSAGE);
  }
  if (
    !parties.supplierName ||
    !parties.supplierGstin ||
    !parties.supplierAddress ||
    !parties.supplierStateCode
  ) {
    // An unregistered or misconfigured platform issues no tax invoice.
    throw new OpsRefusal(
      GST_REGISTRATION_REQUIRED,
      GST_INVOICE_REGISTRATION_MESSAGE,
      403,
    );
  }
}

/**
 * The GST heads of an organisation invoice, from the parties it copies and the
 * buyer's country (`orgBuyerCountry`). Every minter and the draft issue use
 * this one classification: domestic intra- or inter-State, or an export that
 * is zero-rated only under a valid LUT.
 */
export function orgInvoiceGst(params: {
  subtotalPaise: number;
  /** Tax already charged on the supply; split into heads instead of levied again. */
  taxPaise?: number;
  parties: InvoiceParties;
  supplierStateCode: string | null;
  buyerCountry: "IN" | "US";
  hsnCode?: string;
}): GstBreakdown {
  return deriveGstBreakdown({
    subtotalPaise: params.subtotalPaise,
    taxPaise: params.taxPaise,
    supplierStateCode: params.supplierStateCode,
    buyerStateCode: params.parties.buyerStateCode,
    buyerGstin: params.parties.buyerGstin,
    buyerCountry: params.buyerCountry,
    hsnCode: params.hsnCode,
  });
}

/** One read of the organisation on `tx`, turned into the parties an invoice copies. */
export async function snapshotInvoiceParties(
  tx: Tx,
  organizationId: string,
): Promise<InvoiceParties> {
  const org = await tx.organization.findUniqueOrThrow({
    where: { id: organizationId },
    select: INVOICE_PARTIES_ORG_SELECT,
  });
  return invoiceParties(org, getPlatformSupplier());
}

/** The party columns a reader selects to print an issued invoice or its credit note. */
export const INVOICE_PARTIES_SELECT = {
  buyerGstin: true,
  buyerLegalName: true,
  buyerAddressLine1: true,
  buyerAddressLine2: true,
  buyerCity: true,
  buyerPincode: true,
  buyerStateCode: true,
  supplierName: true,
  supplierGstin: true,
  supplierAddress: true,
  supplierStateCode: true,
} satisfies Prisma.OrganizationInvoiceSelect;

export interface PrintedParty {
  name: string;
  gstin: string | null;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  pincode: string;
  stateCode: string;
  /** The address as one printed line. */
  address: string;
}

export interface PrintedSupplier {
  name: string;
  gstin: string;
  address: string;
  stateCode: string;
}

/**
 * PURE. The parties an issued invoice prints, from its own columns only; null
 * when the row carries no complete snapshot (a draft, or one never issued).
 */
export function printedInvoiceParties(
  row: InvoiceParties,
): { buyer: PrintedParty; supplier: PrintedSupplier } | null {
  const {
    buyerLegalName,
    buyerAddressLine1,
    buyerCity,
    buyerPincode,
    buyerStateCode,
    supplierName,
    supplierGstin,
    supplierAddress,
    supplierStateCode,
  } = row;
  if (
    !buyerLegalName ||
    !buyerAddressLine1 ||
    !buyerCity ||
    !buyerPincode ||
    !buyerStateCode ||
    !supplierName ||
    !supplierGstin ||
    !supplierAddress ||
    !supplierStateCode
  ) {
    return null;
  }
  const street = [buyerAddressLine1, row.buyerAddressLine2]
    .filter(Boolean)
    .join(", ");
  return {
    buyer: {
      name: buyerLegalName,
      gstin: row.buyerGstin,
      addressLine1: buyerAddressLine1,
      addressLine2: row.buyerAddressLine2,
      city: buyerCity,
      pincode: buyerPincode,
      stateCode: buyerStateCode,
      address: `${street}, ${buyerCity} - ${buyerPincode}`,
    },
    supplier: {
      name: supplierName,
      gstin: supplierGstin,
      address: supplierAddress,
      stateCode: supplierStateCode,
    },
  };
}
