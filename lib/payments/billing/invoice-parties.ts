/**
 * The two parties an organisation invoice names (CGST Rule 46): the buyer from
 * the organisation's tax row and the supplier from the platform identity, read
 * once and copied onto the invoice when it is issued. Every reader prints the
 * copy, so an issued invoice never changes after the organisation edits itself.
 */
import type { Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { REGISTERED_OFFICE } from "@/lib/company";
import {
  deriveGstBreakdown,
  type GstBreakdown,
  orgBuyerCountry,
} from "@/lib/compliance/gst";
import { countryName } from "@/lib/compliance/iso-countries";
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
      registeredRegion: true,
      registeredPostalCode: true,
      registeredCountryCode: true,
    },
  },
} satisfies Prisma.OrganizationSelect;

export type InvoicePartiesOrg = Prisma.OrganizationGetPayload<{
  select: typeof INVOICE_PARTIES_ORG_SELECT;
}>;

/** The thirteen OrganizationInvoice columns that name the parties. */
export interface InvoiceParties {
  buyerGstin: string | null;
  buyerLegalName: string | null;
  buyerAddressLine1: string | null;
  buyerAddressLine2: string | null;
  buyerCity: string | null;
  buyerRegion: string | null;
  buyerPostalCode: string | null;
  buyerCountryCode: string | null;
  /** The buyer's GST state; null for a buyer outside India. */
  buyerStateCode: string | null;
  supplierName: string | null;
  supplierGstin: string | null;
  supplierAddress: string | null;
  supplierStateCode: string | null;
}

export const ORG_ADDRESS_REQUIRED = "ORG_ADDRESS_REQUIRED";
export const ORG_ADDRESS_REQUIRED_MESSAGE =
  "Add your organisation's registered address (line 1, city and country; in India also the PIN code and the GST state) in billing settings before an invoice can be issued.";
export const ORG_ADDRESS_COUNTRY_MISMATCH = "ORG_ADDRESS_COUNTRY_MISMATCH";
export const ORG_ADDRESS_COUNTRY_MISMATCH_MESSAGE =
  "The registered address's country does not match how this organisation is billed: an organisation billed in India needs an address in India, and an export organisation one outside India.";

const INDIAN_PIN = /^[1-9][0-9]{5}$/;

/** PURE. The parties as `org` and `supplier` stand now; the legal name falls back to the trade name. */
export function invoiceParties(
  org: InvoicePartiesOrg,
  supplier: PlatformSupplier | null,
): InvoiceParties {
  const tax = org.taxInfo;
  const country = tax?.registeredCountryCode ?? null;
  return {
    buyerGstin: tax?.gstin ?? null,
    buyerLegalName: tax?.legalName?.trim() || org.name,
    buyerAddressLine1: tax?.registeredAddressLine1 ?? null,
    buyerAddressLine2: tax?.registeredAddressLine2 ?? null,
    buyerCity: tax?.registeredCity ?? null,
    buyerRegion: tax?.registeredRegion ?? null,
    buyerPostalCode: tax?.registeredPostalCode ?? null,
    buyerCountryCode: country,
    // A buyer outside India has no GST state, whatever the tax row holds.
    buyerStateCode:
      country !== null && country !== "IN"
        ? null
        : numericStateCode(tax?.gstin, tax?.gstStateCode),
    supplierName: supplier?.name ?? null,
    supplierGstin: supplier?.gstin ?? null,
    supplierAddress: supplier?.address ?? null,
    // getPlatformSupplier() only returns a GSTIN from the registered office's state.
    supplierStateCode: supplier
      ? (numericStateCode(supplier.gstin, null) ?? REGISTERED_OFFICE.stateCode)
      : null,
  };
}

/**
 * PURE. True when the buyer has the address an issued invoice must print: in
 * India a 6-digit PIN and a GST state, elsewhere no GST state and, where the country has one, a postal code.
 */
function buyerAddressWhole(parties: InvoiceParties): boolean {
  const { buyerAddressLine1, buyerCity, buyerPostalCode, buyerCountryCode } =
    parties;
  if (!buyerAddressLine1?.trim() || !buyerCity?.trim() || !buyerCountryCode) {
    return false;
  }
  return buyerCountryCode === "IN"
    ? INDIAN_PIN.test(buyerPostalCode ?? "") && parties.buyerStateCode !== null
    : parties.buyerStateCode === null;
}

/** PURE. True when the address's country agrees with the buyer's GST country. */
function buyerAddressCountryAgrees(
  parties: InvoiceParties,
  buyerCountry: "IN" | "US",
): boolean {
  return (parties.buyerCountryCode === "IN") === (buyerCountry === "IN");
}

/** PURE. Why the buyer's address blocks issuing an invoice, or null when it does not. */
export function buyerAddressProblem(
  parties: InvoiceParties,
  buyerCountry: "IN" | "US",
): { code: string; message: string } | null {
  if (!buyerAddressWhole(parties)) {
    return {
      code: ORG_ADDRESS_REQUIRED,
      message: ORG_ADDRESS_REQUIRED_MESSAGE,
    };
  }
  if (!buyerAddressCountryAgrees(parties, buyerCountry)) {
    return {
      code: ORG_ADDRESS_COUNTRY_MISMATCH,
      message: ORG_ADDRESS_COUNTRY_MISMATCH_MESSAGE,
    };
  }
  return null;
}

/** PURE. True when the parties can go on an issued invoice for this buyer country. */
export function buyerAddressComplete(
  parties: InvoiceParties,
  buyerCountry: "IN" | "US",
): boolean {
  return buyerAddressProblem(parties, buyerCountry) === null;
}

/**
 * Refuses to issue without every party particular; mirrors the CHECK
 * `organization_invoice_parties_complete`, so the caller answers a refusal
 * instead of a constraint error.
 */
export function assertIssuableParties(
  parties: InvoiceParties,
  buyerCountry: "IN" | "US",
): void {
  const problem = buyerAddressProblem(parties, buyerCountry);
  if (problem) throw new OpsRefusal(problem.code, problem.message);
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
 * The GST heads of an organisation invoice: the buyer's country comes only from
 * `orgBuyerCountry`, so every minter and the draft issue classify alike.
 */
export function orgInvoiceGst(params: {
  subtotalPaise: number;
  /** Tax already charged on the supply; split into heads instead of levied again. */
  taxPaise?: number;
  parties: InvoiceParties;
  org: { dataResidencyRegion: string };
  supplierStateCode: string | null;
  hsnCode?: string;
  /** The issue instant; the LUT is judged at it, and `lutNumberForSupply` takes the same one. */
  now: Date;
}): GstBreakdown {
  return deriveGstBreakdown({
    subtotalPaise: params.subtotalPaise,
    taxPaise: params.taxPaise,
    supplierStateCode: params.supplierStateCode,
    buyerStateCode: params.parties.buyerStateCode,
    buyerGstin: params.parties.buyerGstin,
    buyerCountry: orgBuyerCountry(params.org),
    hsnCode: params.hsnCode,
    now: params.now,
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
  buyerRegion: true,
  buyerPostalCode: true,
  buyerCountryCode: true,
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
  region: string | null;
  /** Null where the country has no postcodes. */
  postalCode: string | null;
  countryCode: string;
  /** The GST state; null for a buyer outside India. */
  stateCode: string | null;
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
    buyerPostalCode,
    buyerCountryCode,
    supplierName,
    supplierGstin,
    supplierAddress,
    supplierStateCode,
  } = row;
  if (
    !buyerLegalName ||
    !buyerAddressLine1 ||
    !buyerCity ||
    !buyerCountryCode ||
    (buyerCountryCode === "IN" && (!buyerPostalCode || !row.buyerStateCode)) ||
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
  const place = [buyerCity, row.buyerRegion].filter(Boolean).join(", ");
  const postcode = buyerPostalCode ? ` - ${buyerPostalCode}` : "";
  const country =
    buyerCountryCode === "IN" ? "" : `, ${countryName(buyerCountryCode)}`;
  return {
    buyer: {
      name: buyerLegalName,
      gstin: row.buyerGstin,
      addressLine1: buyerAddressLine1,
      addressLine2: row.buyerAddressLine2,
      city: buyerCity,
      region: row.buyerRegion,
      postalCode: buyerPostalCode,
      countryCode: buyerCountryCode,
      stateCode: row.buyerStateCode,
      address: `${street}, ${place}${postcode}${country}`,
    },
    supplier: {
      name: supplierName,
      gstin: supplierGstin,
      address: supplierAddress,
      stateCode: supplierStateCode,
    },
  };
}
