/**
 * Documents of an organisation for test sales. Bookings, credit and payment work on them as on real ones, but their
 * number is from no series and they are no tax document.
 */
import type { Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { newId } from "@/lib/ids/new-id";
import { readGoLive, saleKindAt } from "@/lib/payments/go-live";

/** No number of a real series has an underscore (`fitPrefixToRule46`). */
const TEST_NUMBER_PREFIX = "TEST_";

export const hasTestNumber = (documentNumber: string): boolean =>
  documentNumber.startsWith(TEST_NUMBER_PREFIX);

/** Unescaped, LIKE reads the underscore as any character. */
const TEST_NUMBER_WHERE = {
  invoiceNumber: {
    startsWith: TEST_NUMBER_PREFIX.replace("_", String.raw`\_`),
  },
};

/** As a filter: every document but those with a test number. */
export const REAL_NUMBER_WHERE = { NOT: TEST_NUMBER_WHERE };

/** Sixteen characters, the width of the column and of a real number. */
export const testDocumentNumber = (): string =>
  `${TEST_NUMBER_PREFIX}${newId().slice(-11).toUpperCase()}`;

/** Whether a document made at `at` is a test. Refuses under a wrong setting, because a number can't be taken back. */
export function isTestDocumentAt(at: Date): boolean {
  const kind = saleKindAt(at);
  if (kind === "UNDECIDED") {
    throw new OpsRefusal(
      "INVOICE_SERVICE_UNAVAILABLE",
      "Invoice service is temporarily unavailable.",
      503,
    );
  }
  return kind === "TEST";
}

/**
 * Whether an issued organisation invoice is for a test sale, a real number taken before the moment included. One that
 * can't be judged now is not, so its refund is never stopped.
 */
export const isTestOrgInvoice = (invoice: {
  invoiceNumber: string;
  issuedAt: Date | null;
}): boolean =>
  hasTestNumber(invoice.invoiceNumber) ||
  (invoice.issuedAt !== null && saleKindAt(invoice.issuedAt) === "TEST");

/** The moment once it has passed: from then on an unpaid test invoice is over. */
function passedMoment(now: Date): Date | null {
  const goLive = readGoLive();
  return goLive.state === "set" && now >= goLive.at ? goLive.at : null;
}

/** Whether this issued invoice is a test that is over: nobody can pay it and nobody is reminded of it. */
export const isEndedTestInvoice = (
  invoice: { invoiceNumber: string; issuedAt: Date | null },
  now: Date = new Date(),
): boolean => passedMoment(now) !== null && isTestOrgInvoice(invoice);

/** {@link isEndedTestInvoice} as a filter; null while none is over. */
export function endedTestInvoiceWhere(
  now: Date = new Date(),
): Prisma.OrganizationInvoiceWhereInput | null {
  const at = passedMoment(now);
  return at && { OR: [TEST_NUMBER_WHERE, { issuedAt: { lt: at } }] };
}

/** Every other issued invoice, as a filter. */
export function notEndedTestInvoiceWhere(
  now: Date = new Date(),
): Prisma.OrganizationInvoiceWhereInput {
  const at = passedMoment(now);
  return at ? { ...REAL_NUMBER_WHERE, issuedAt: { gte: at } } : {};
}
