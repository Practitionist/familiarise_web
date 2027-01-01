/**
 * The Invoices & tax lists' response bodies as Zod schemas, shared by the
 * route that builds them and the tabs that parse them. Client-safe: no Prisma
 * client.
 */

import { OrgInvoiceStatus } from "@prisma/client";
import { z } from "zod";

import { bookingRefSchema, personRefSchema } from "./money-list-schemas";

const pageMeta = {
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
};

/** The amounts an invoice states, in paise, as stored on the invoice. */
const statedAmounts = {
  taxableValuePaise: z.number(),
  cgstPaise: z.number(),
  sgstPaise: z.number(),
  igstPaise: z.number(),
  totalPaise: z.number(),
  currency: z.string(),
};

/** A learner invoice is issued until a credit note is raised against it. */
export const CONSUMER_INVOICE_STATUSES = ["ISSUED", "CREDIT_NOTED"] as const;

const creditNoteRefSchema = z.object({
  number: z.string(),
  /** Raised after the tax-reversal cutoff, so it reverses no tax. */
  commercial: z.boolean(),
});
export type CreditNoteRef = z.infer<typeof creditNoteRefSchema>;

const consumerInvoiceListItemSchema = z.object({
  id: z.string(),
  paymentId: z.string(),
  invoiceNumber: z.string(),
  issuedAt: z.string(),
  /** The buyer as the invoice names them; the email is null where the viewer may not see it. */
  buyer: personRefSchema,
  ...statedAmounts,
  status: z.enum(CONSUMER_INVOICE_STATUSES),
  /** Oldest first. */
  creditNotes: z.array(creditNoteRefSchema),
  /** The booking the invoice bills; null for a sale with no booking. */
  booking: bookingRefSchema.nullable(),
  pdfUrl: z.string(),
});
export type ConsumerInvoiceListItem = z.infer<
  typeof consumerInvoiceListItemSchema
>;

export const consumerInvoiceListPageSchema = z.object({
  invoices: z.array(consumerInvoiceListItemSchema),
  ...pageMeta,
});

/** Credit of one earlier invoice that paid part of this one. */
export const creditUseSchema = z.object({
  invoiceId: z.string(),
  invoiceNumber: z.string(),
  amountPaise: z.number(),
});

/** Credit of this invoice that staff sent back by bank transfer. */
export const creditSentSchema = z.object({
  amountPaise: z.number(),
  reference: z.string(),
  sentOn: z.string(),
});

const orgInvoiceListItemSchema = z.object({
  id: z.string(),
  invoiceNumber: z.string(),
  status: z.nativeEnum(OrgInvoiceStatus),
  /** Null until the invoice is issued. */
  issuedAt: z.string().nullable(),
  createdAt: z.string(),
  dueDate: z.string(),
  paidAt: z.string().nullable(),
  organization: z.object({ id: z.string(), name: z.string() }),
  /** The buyer's GSTIN as the invoice states it. */
  gstin: z.string().nullable(),
  ...statedAmounts,
  /** The total less credit notes, receipts and earlier invoices' credit, never below zero. */
  outstandingPaise: z.number().nonnegative(),
  /** Its credit notes settled it and no money came for it. */
  settledByCreditNote: z.boolean(),
  creditTaken: z.array(creditUseSchema),
  creditSent: z.array(creditSentSchema),
  /** Null for a draft, which has no document yet. */
  pdfUrl: z.string().nullable(),
});
export type OrgInvoiceListItem = z.infer<typeof orgInvoiceListItemSchema>;

export const orgInvoiceListPageSchema = z.object({
  invoices: z.array(orgInvoiceListItemSchema),
  ...pageMeta,
  /** Every overdue organisation invoice, whatever the list is filtered to. */
  overdueCount: z.number().int().nonnegative(),
});
