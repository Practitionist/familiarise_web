import type { Tx } from "@/lib/prisma";
import { PLATFORM_INVOICE_PREFIX } from "@/lib/company";
import { draftNumber } from "@/lib/payments/billing/draft-number";
import {
  isTestDocumentAt,
  testDocumentNumber,
} from "@/lib/payments/billing/test-documents";
/**
 * Per-org invoice numbering — CGST Rule 46 sequential rule.
 *
 * Allocations are atomic per (organizationId, fiscalYear): an
 * INSERT … ON CONFLICT DO UPDATE … RETURNING pattern against the
 * `OrgInvoiceCounter` table reserves the next `nextSeq` even under
 * concurrent invoice creation. The @@unique on (organizationId,
 * invoiceNumber) is the belt; this counter is the suspenders so the
 * belt never has to retry.
 *
 * Format: `<PREFIX>-<FY>-<SEQ>` where SEQ is a 4-digit zero-padded
 * monotonic integer. PREFIX falls back to Organization.slug when
 * Organization.invoiceNumberPrefix is null.
 *
 * Indian fiscal year runs April–March. An invoice issued in April 2026
 * lands in FY 2026; one issued in March 2026 lands in FY 2025.
 */

/**
 * CGST Rule 46(b): a tax-invoice number may not exceed sixteen characters.
 * Rule 53 imposes the same limit on credit notes. #789 — the prior code
 * concatenated the org prefix without bound, so `<PREFIX>-CN-<FY>-<SEQ>`
 * overflowed sixteen characters for any prefix longer than three (e.g.
 * `WIPRO-CN-2026-0001` = 18 chars, a live Rule 53 breach).
 */
export const GST_DOC_NUMBER_MAX_LEN = 16;

/**
 * Cap an org prefix so the whole document number fits within
 * {@link GST_DOC_NUMBER_MAX_LEN}. `nonPrefixLength` is the length of every
 * character the format contributes around the prefix (separators, the fiscal
 * year, and the zero-padded sequence), so the budget shrinks automatically if
 * a sequence ever grows past four digits. The truncation is deterministic, and
 * within-org uniqueness still rests on the sequence, so a shortened prefix
 * never collides with another number for the same organization.
 */
export function fitPrefixToRule46(
  prefix: string,
  nonPrefixLength: number,
): string {
  const sanitized = prefix.replace(/[^A-Za-z0-9/-]/g, "").replace(/^[-/]+/, "");
  const budget = GST_DOC_NUMBER_MAX_LEN - nonPrefixLength;
  return budget >= 1 ? sanitized.slice(0, budget) : "";
}

export function indianFiscalYear(d: Date): number {
  // #776 — the Indian FY (Apr–Mar) is reckoned in IST, not UTC. An invoice issued
  // just after midnight IST on Apr 1 (before 05:30 IST) is still Mar 31 in UTC;
  // computing the FY in UTC would file it under the previous FY and desync the
  // invoice number's FY from its IST issue date (CGST Rule 46 sequential breach).
  // Shift into IST (UTC+5:30) before extracting year/month.
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth(); // Jan=0, Apr=3
  return m >= 3 ? y : y - 1;
}

/**
 * Atomically reserve the next sequence number for (orgId, fiscalYear).
 * Caller must be inside a Prisma $transaction.
 */
export async function allocateOrgInvoiceSeq(
  tx: Tx,
  organizationId: string,
  fiscalYear: number,
): Promise<number> {
  // ORM upsert (no raw SQL), same atomic pattern as allocateOrgCreditNoteSeq:
  // create seeds nextSeq=2 and allocates seq 1; the update path increments and we
  // return the pre-increment value (nextSeq-1). The increment is a single DB-level
  // op and the compound @@id/ON CONFLICT serialises concurrent allocations.
  const counter = await tx.orgInvoiceCounter.upsert({
    where: { organizationId_fiscalYear: { organizationId, fiscalYear } },
    create: { organizationId, fiscalYear, nextSeq: 2 },
    update: { nextSeq: { increment: 1 } },
    select: { nextSeq: true },
  });
  return counter.nextSeq - 1;
}

export interface OrgInvoiceNumberInput {
  id: string;
  slug: string;
  invoiceNumberPrefix: string | null;
}

/**
 * What an invoice is created with: its number once it is issued, and until then a stand-in from no series.
 * Taken after its purchase order is drawn, in every path: two that lock the order and the series the other way round deadlock.
 */
export const numberForNewInvoice = (
  tx: Tx,
  org: OrgInvoiceNumberInput,
  args: { issue: boolean; at: Date },
): Promise<{ invoiceNumber: string; fiscalYear: number }> =>
  args.issue
    ? generateOrgInvoiceNumber(tx, org, args.at)
    : Promise.resolve({
        invoiceNumber: draftNumber(),
        fiscalYear: indianFiscalYear(args.at),
      });

/** The organisation's next number, or one from no series for a test invoice. */
export async function generateOrgInvoiceNumber(
  tx: Tx,
  org: OrgInvoiceNumberInput,
  issuedAt: Date,
): Promise<{ invoiceNumber: string; fiscalYear: number }> {
  const fiscalYear = indianFiscalYear(issuedAt);
  if (isTestDocumentAt(issuedAt)) {
    return { invoiceNumber: testDocumentNumber(), fiscalYear };
  }
  const seq = await allocateOrgInvoiceSeq(tx, org.id, fiscalYear);
  const padded = seq.toString().padStart(4, "0");
  // `<PREFIX>-<FY>-<SEQ>`: two separators + the fiscal year + the sequence sit
  // around the prefix.
  const nonPrefixLength = 2 + String(fiscalYear).length + padded.length;
  const prefix = fitPrefixToRule46(
    (org.invoiceNumberPrefix ?? org.slug).toUpperCase(),
    nonPrefixLength,
  );
  return {
    invoiceNumber: prefix
      ? `${prefix}-${fiscalYear}-${padded}`
      : `${fiscalYear}-${padded}`,
    fiscalYear,
  };
}

// ============================================================================
// Platform (B2C) invoice numbering — #1365
// ============================================================================

/**
 * The platform-wide invoice prefix for consumer tax invoices. One series
 * serves every B2C buyer, so unlike the org series there is no per-tenant
 * prefix to fall back to; it is `PLATFORM_INVOICE_PREFIX` in `lib/company.ts`.
 */
function platformPrefix(nonPrefixLength: number): string {
  return fitPrefixToRule46(
    PLATFORM_INVOICE_PREFIX.toUpperCase(),
    nonPrefixLength,
  );
}

/**
 * Atomically reserve the next platform invoice sequence for a fiscal year.
 * Same shape as {@link allocateOrgInvoiceSeq}: the create path seeds
 * `nextSeq = 2` and allocates 1, the update path increments and allocates the
 * pre-increment value. Caller must be inside a Prisma $transaction.
 */
export async function allocatePlatformInvoiceSeq(
  tx: Tx,
  fiscalYear: number,
): Promise<number> {
  const counter = await tx.platformInvoiceCounter.upsert({
    where: { fiscalYear },
    create: { fiscalYear, nextSeq: 2 },
    update: { nextSeq: { increment: 1 } },
    select: { nextSeq: true },
  });
  return counter.nextSeq - 1;
}

/**
 * Generate the next consumer tax-invoice number: `<PREFIX>-<FY>-<SEQ5>`.
 *
 * Five sequence digits (99,999 invoices per fiscal year) because one series
 * covers every consumer supply on the platform, not one buyer's. Two
 * separators plus the four-digit fiscal year plus five digits is eleven
 * characters, leaving five for the prefix inside the Rule 46(b) sixteen.
 */
export async function generateConsumerInvoiceNumber(
  tx: Tx,
  issuedAt: Date,
): Promise<{ invoiceNumber: string; fiscalYear: number; seq: number }> {
  const fiscalYear = indianFiscalYear(issuedAt);
  const seq = await allocatePlatformInvoiceSeq(tx, fiscalYear);
  const padded = seq.toString().padStart(5, "0");
  const nonPrefixLength = 2 + String(fiscalYear).length + padded.length;
  const prefix = platformPrefix(nonPrefixLength);
  return {
    invoiceNumber: prefix
      ? `${prefix}-${fiscalYear}-${padded}`
      : `${fiscalYear}-${padded}`,
    fiscalYear,
    seq,
  };
}
