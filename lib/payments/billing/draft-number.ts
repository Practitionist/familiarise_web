/**
 * What a draft organisation invoice holds in place of a number. It takes its number, and draws its purchase order, when
 * it is issued, so a cancelled draft leaves no gap in the series and no balance to give back. Client-safe.
 */
import { newId } from "@/lib/ids/new-id";

/** No number of a real series has an underscore (`fitPrefixToRule46`). */
const DRAFT_PREFIX = "DRAFT_";

/** Sixteen characters, the width of a real number, and unique beside the others. */
export const draftNumber = (): string =>
  `${DRAFT_PREFIX}${newId().slice(-10).toUpperCase()}`;

/** False for a draft made while drafts still took a number and drew their purchase order. */
export const isDraftNumber = (invoiceNumber: string): boolean =>
  invoiceNumber.startsWith(DRAFT_PREFIX);

/** An invoice's number as people read it. */
export const invoiceNumberText = (invoiceNumber: string): string =>
  isDraftNumber(invoiceNumber) ? "Draft" : invoiceNumber;
