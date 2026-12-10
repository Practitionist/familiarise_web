/**
 * GST (Goods and Services Tax) derivation — INDIA COMPLIANCE.
 *
 * STATUS: LIVE (#771 P2 — header corrected; this was never a stub).
 * `deriveGstBreakdown` computes CGST/SGST vs IGST and zero-rated export. It
 * needs `buyerStateCode` (from Organization.gstStateCode) to pick intra- vs
 * inter-state; it falls back to IGST when the state is unknown — #771 §8 wants
 * that state made mandatory for B2B invoices. SAC default 999293 (commercial
 * training and coaching); 998311 is management consulting and 998314 is IT
 * design and development, so neither fits a coaching line by default.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * LIVE IMPLEMENTATION REQUIREMENTS (follow-up PR)
 * ─────────────────────────────────────────────────────────────────────────
 *
 * 1. Place-of-supply resolution (Sec 12 & 13 IGST Act):
 *      - B2B (both parties registered): place-of-supply = buyer's GSTIN state.
 *      - B2C: place-of-supply = buyer's registered address state.
 *      - Cross-border export of services (supplier IN → buyer foreign):
 *          * Zero-rated under IGST Act s.16 if payment in convertible forex.
 *          * Requires LUT (Letter of Undertaking) filed with GST authorities
 *            — captured in `OrganizationInvoice.lutNumber`.
 *      - Imports of services (foreign supplier → buyer IN): reverse charge
 *          mechanism (RCM) — `reverseCharge = true`, buyer pays GST.
 *
 * 2. IGST vs CGST+SGST split:
 *      - If place-of-supply state == supplier state → CGST (9%) + SGST (9%)
 *        = 18% total. Split 50/50.
 *      - If place-of-supply state != supplier state → IGST 18% only.
 *      - For services, default SAC code is 999293 (commercial training and coaching).
 *      - Consultancy may be 998311 (management consulting) or 998399 (other professional services).
 *
 * 3. GSTIN format: 15 characters. First 2 = state code. Characters 3-12 =
 *    PAN. Character 13 = entity number. Character 14 = 'Z' literal.
 *    Character 15 = checksum.
 *    Regex: /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.
 *
 * 4. Regular vs composition scheme (`gstRegStatus`):
 *      - REGULAR: normal 18% with ITC.
 *      - COMPOSITION: 6% flat, no ITC (unlikely for B2B SaaS; flagged only).
 *      - UNREGISTERED: no GST, but buyer may apply RCM.
 *
 * 5. Invoice numbering: sequential per financial year per billing account,
 *    must be continuous. Use a DB sequence or row-lock helper — never
 *    regenerate after issue.
 *
 * ─────────────────────────────────────────────────────────────────────────
 */

import { numericStateCode } from "./state-codes";
import { hasValidPlatformLut } from "./lut";

export type GstReason =
  | "EXPORT_NO_LUT_IGST"
  | "ZERO_RATED_EXPORT"
  /** Charged nothing as a zero-rated export, but no LUT is valid now: not issuable. */
  | "EXPORT_LUT_LAPSED"
  /** IGST was charged before a LUT took effect; tax follows the time of supply, so it stays. */
  | "EXPORT_IGST_CHARGED"
  | "INTRA_STATE_CGST_SGST"
  | "INTER_STATE_IGST"
  | "IGST_STATE_UNKNOWN";

export interface GstBreakdown {
  subtotalPaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  totalPaise: number;
  hsnCode: string;
  placeOfSupply: string | null;
  reverseCharge: boolean;
  reason: GstReason;
}

/** The standard rate for SAC 999293, 998311 and 998399; intra-state it splits into two equal halves. */
export const GST_STANDARD_RATE_PERCENT = 18;
const GST_RATE = GST_STANDARD_RATE_PERCENT / 100;

/** The GST place-of-supply code for a recipient outside India ("96 - Other Country" on the GST portal). */
export const EXPORT_PLACE_OF_SUPPLY = "96";

/**
 * The endorsements an export invoice carries, as the case may be, in the words of
 * CGST Rules 2017, Rule 46 (the proviso on the export of goods or services).
 */
export const EXPORT_ENDORSEMENT_IGST_PAID =
  "SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS ON PAYMENT OF INTEGRATED TAX";
export const EXPORT_ENDORSEMENT_UNDER_LUT =
  "SUPPLY MEANT FOR EXPORT/SUPPLY TO SEZ UNIT OR SEZ DEVELOPER FOR AUTHORISED OPERATIONS UNDER BOND OR LETTER OF UNDERTAKING WITHOUT PAYMENT OF INTEGRATED TAX";

/**
 * PURE. The Rule 46 endorsements of an issued invoice, from its own columns. One
 * invoice can bill exports of both kinds: bookings that paid IGST beside bookings under the LUT.
 */
export function exportEndorsements(invoice: {
  placeOfSupply?: string | null;
  igstPaise: number;
  lutNumber: string | null;
}): string[] {
  if (invoice.placeOfSupply !== EXPORT_PLACE_OF_SUPPLY) return [];
  return [
    ...(invoice.igstPaise > 0 ? [EXPORT_ENDORSEMENT_IGST_PAID] : []),
    ...(invoice.lutNumber !== null ? [EXPORT_ENDORSEMENT_UNDER_LUT] : []),
  ];
}

/** PURE. The value of the lines billed at 0% beside taxed ones; 0 when one rate covers the invoice. */
export function untaxedLinesPaise(
  lines: {
    quantity: number;
    unitPricePaise: number;
    taxPaise: number | null;
  }[],
): number {
  if (!lines.some((l) => l.taxPaise !== null && l.taxPaise > 0)) return 0;
  return lines
    .filter((l) => l.taxPaise === 0)
    .reduce((sum, l) => sum + l.quantity * l.unitPricePaise, 0);
}

/** An organisation's GST buyer country: domestic only when its data residency is India. */
export function orgBuyerCountry(org: {
  dataResidencyRegion: string;
}): "IN" | "US" {
  return org.dataResidencyRegion === "IN" ? "IN" : "US";
}

/**
 * Derives GST breakdown for an invoice line subtotal.
 *
 * Rules (Sec 12 & 13 IGST Act):
 *  - Export (buyerCountry !== "IN"): zero-rated under IGST Act s.16
 *  - Intra-state (buyerState === supplierState): CGST 9% + SGST 9%
 *  - Inter-state (buyerState !== supplierState): IGST 18%
 *  - Unknown buyer state → falls back to IGST (conservative)
 */
export function deriveGstBreakdown(params: {
  subtotalPaise: number;
  /** Tax already charged on the supply; split into heads instead of levied again. */
  taxPaise?: number;
  supplierStateCode: string | null;
  buyerStateCode: string | null;
  buyerCountry: string;
  hsnCode?: string;
  /** The instant the LUT is judged at; pass the same one to `lutNumberForSupply`. */
  now?: Date;
  // Optional GSTINs — when present their first 2 chars are the authoritative
  // state code and win over the stored/env codes.
  supplierGstin?: string | null;
  buyerGstin?: string | null;
}): GstBreakdown {
  const hsnCode = params.hsnCode ?? "999293";

  // #1132 — the two sides are stored in different representations and so never
  // compared equal: the seller is env-sourced alpha ("KA") while the buyer is
  // written numeric ("29") because the settings form strips non-digits. That
  // made the intra-state branch below unreachable and billed every domestic
  // customer IGST. Normalise both to the numeric code before comparing.
  const buyerState = numericStateCode(
    params.buyerGstin ?? null,
    params.buyerStateCode,
  );
  const supplierState = numericStateCode(
    params.supplierGstin ?? null,
    params.supplierStateCode,
  );

  // Derived AFTER resolution, not from the raw input: with buyerStateCode "27"
  // and a buyerGstin starting "29", the tax legs used 29 while the stored
  // place-of-supply still said 27 — an invoice whose heads and whose declared
  // place of supply disagree. When the buyer gave us something we cannot
  // resolve, report null rather than echoing an unusable code or silently
  // falling back to the supplier's own state.
  const placeOfSupply =
    params.buyerStateCode || params.buyerGstin
      ? buyerState
      : (supplierState ?? null);

  // Zero-rated export — but ONLY under a LUT valid for the current FY
  // (Rule 96A / Form RFD-11). Without one the supply is taxable at 18% IGST.
  // An export's place of supply is the recipient's location, outside India.
  if (params.buyerCountry !== "IN") {
    const exportHeads = (igstPaise: number, reason: GstReason) => ({
      subtotalPaise: params.subtotalPaise,
      igstPaise,
      cgstPaise: 0,
      sgstPaise: 0,
      totalPaise: params.subtotalPaise + igstPaise,
      hsnCode,
      placeOfSupply: EXPORT_PLACE_OF_SUPPLY,
      reverseCharge: false,
      reason,
    });
    const charged = params.taxPaise;
    if (!hasValidPlatformLut(params.now)) {
      if (charged === 0 && params.subtotalPaise > 0) {
        return exportHeads(0, "EXPORT_LUT_LAPSED");
      }
      return exportHeads(
        charged ?? Math.round(params.subtotalPaise * GST_RATE),
        "EXPORT_NO_LUT_IGST",
      );
    }
    if (charged !== undefined && charged > 0) {
      return exportHeads(charged, "EXPORT_IGST_CHARGED");
    }
    return exportHeads(0, "ZERO_RATED_EXPORT");
  }

  // #778 §C — deliberate exemption from the floor-everywhere policy: this is
  // a statutory LEVY computation, not a split. Flooring would systematically
  // under-collect output tax; nearest-rounding matches invoice practice
  // (Sec 170 rounds to the rupee at the document level). The CGST/SGST halves
  // below still floor+remainder so the parts sum exactly.
  const taxPaise =
    params.taxPaise ?? Math.round(params.subtotalPaise * GST_RATE);

  // Intra-state: CGST + SGST split 50/50. An unresolvable state on either side
  // stays null and falls through to IGST — never treat unknown as a match.
  if (buyerState && supplierState && buyerState === supplierState) {
    // #776 — deterministic split: floor CGST, SGST absorbs the odd-paise
    // remainder so cgst+sgst === taxPaise exactly. The prior `Math.round(taxPaise/2)`
    // on both legs over-stated the total by 1 paise for odd taxPaise (~50% of
    // non-round subtotals), inflating OrganizationInvoice.totalPaise and
    // desyncing the accrual vs INVOICE_PAID ledger postings.
    const cgstPaise = Math.floor(taxPaise / 2);
    const sgstPaise = taxPaise - cgstPaise;
    return {
      subtotalPaise: params.subtotalPaise,
      igstPaise: 0,
      cgstPaise,
      sgstPaise,
      totalPaise: params.subtotalPaise + taxPaise,
      hsnCode,
      placeOfSupply,
      reverseCharge: false,
      reason: "INTRA_STATE_CGST_SGST",
    };
  }

  // Inter-state, or unknown buyer state. #771 §8 — flag the unknown-state case
  // distinctly so a missing place-of-supply that silently defaulted to IGST is
  // visible in the stored reason (auditable), rather than masquerading as a real
  // inter-state supply.
  // Keyed off the resolved codes, not the raw ones: a state we hold but cannot
  // map is just as unknown as an absent one, and must not read as inter-state.
  // #1132 — this covers BOTH sides. An unresolvable SUPPLIER state also lands
  // here (the intra-state branch requires both), and reporting that as
  // INTER_STATE_IGST recorded an unverified classification as a confirmed one.
  const igstReason: GstReason =
    !buyerState || !supplierState ? "IGST_STATE_UNKNOWN" : "INTER_STATE_IGST";
  return {
    subtotalPaise: params.subtotalPaise,
    igstPaise: taxPaise,
    cgstPaise: 0,
    sgstPaise: 0,
    totalPaise: params.subtotalPaise + taxPaise,
    hsnCode,
    placeOfSupply,
    reverseCharge: false,
    reason: igstReason,
  };
}

/**
 * STUB: Validates a GSTIN format. Real impl includes checksum verification.
 */
export function isValidGstin(g: string | null | undefined): boolean {
  if (!g) return false;
  return /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(g);
}

/**
 * STUB: Resolves place-of-supply for a transaction. Returns null for
 * export/import scenarios.
 */
export function resolvePlaceOfSupply(params: {
  supplierStateCode: string | null;
  buyerStateCode: string | null;
  buyerCountry: string;
}): string | null {
  if (params.buyerCountry !== "IN") return null; // export
  return params.buyerStateCode ?? params.supplierStateCode ?? null;
}
