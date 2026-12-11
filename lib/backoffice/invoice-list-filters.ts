/**
 * The query each Invoices & tax list accepts and the `where` it filters by,
 * shared by a list page and its CSV export. Pure: no Prisma client.
 */

import { OrgInvoiceStatus, type Prisma } from "@prisma/client";
import { z } from "zod";

import { searchId, searchUserId } from "@/schemas/common/id";

import { CONSUMER_INVOICE_STATUSES } from "./invoice-list-schemas";
import {
  istMonthRange,
  listMonthSchema,
  type InstantRange,
} from "./list-date-range";
import { OVERDUE_ORG_INVOICE_WHERE } from "./queue-predicates";

const INVOICE_SCOPES = ["b2b", "b2c"] as const;
export type InvoiceScope = (typeof INVOICE_SCOPES)[number];
/** `?scope`: the organisation list unless it names the learner one. */
export const invoiceScopeSchema = z.enum(INVOICE_SCOPES).default("b2b");

/** No status filter: an empty value or `ALL`. */
const everyStatus = z
  .union([z.literal(""), z.literal("ALL")])
  .transform(() => undefined);

const sharedQuery = {
  q: z.string().trim().max(200).optional(),
  month: listMonthSchema.optional(),
  format: z.enum(["csv"]).optional(),
};

export const consumerInvoiceQuerySchema = z.object({
  ...sharedQuery,
  status: z.union([everyStatus, z.enum(CONSUMER_INVOICE_STATUSES)]).optional(),
});
export type ConsumerInvoiceQuery = z.infer<typeof consumerInvoiceQuerySchema>;

export const orgInvoiceQuerySchema = z.object({
  ...sharedQuery,
  status: z.union([everyStatus, z.nativeEnum(OrgInvoiceStatus)]).optional(),
});
export type OrgInvoiceQuery = z.infer<typeof orgInvoiceQuerySchema>;

const contains = (q: string) => ({ contains: q, mode: "insensitive" as const });

/** A learner invoice's month is the month it was issued. */
export function consumerInvoiceWhere(
  query: ConsumerInvoiceQuery,
): Prisma.ConsumerInvoiceWhereInput {
  const and: Prisma.ConsumerInvoiceWhereInput[] = [];
  if (query.q) {
    const paymentId = searchId(query.q);
    const userId = searchUserId(query.q);
    and.push({
      OR: [
        { invoiceNumber: contains(query.q) },
        { buyerName: contains(query.q) },
        { buyerEmail: contains(query.q) },
        ...(paymentId ? [{ paymentId }] : []),
        ...(userId ? [{ userId }] : []),
      ],
    });
  }
  if (query.status === "CREDIT_NOTED") {
    and.push({ creditNotes: { some: {} } });
  }
  if (query.status === "ISSUED") and.push({ creditNotes: { none: {} } });
  if (query.month) and.push({ issuedAt: istMonthRange(query.month) });
  return and.length > 0 ? { AND: and } : {};
}

/** An organisation invoice's month is the month it was issued; a draft's, the month it was created. */
const orgInvoiceMonthWhere = (month: Required<InstantRange>) =>
  ({
    OR: [{ issuedAt: month }, { issuedAt: null, createdAt: month }],
  }) satisfies Prisma.OrganizationInvoiceWhereInput;

/** The overdue filter is the predicate the Overdue line counts by. */
const orgInvoiceStatusWhere = (
  status: OrgInvoiceStatus,
): Prisma.OrganizationInvoiceWhereInput =>
  status === OrgInvoiceStatus.OVERDUE ? OVERDUE_ORG_INVOICE_WHERE : { status };

export function orgInvoiceWhere(
  query: OrgInvoiceQuery,
): Prisma.OrganizationInvoiceWhereInput {
  const and: Prisma.OrganizationInvoiceWhereInput[] = [];
  if (query.q) {
    const id = searchId(query.q);
    and.push({
      OR: [
        { invoiceNumber: contains(query.q) },
        ...(id ? [{ id }] : []),
        { gstin: contains(query.q) },
        { organization: { name: contains(query.q) } },
        { organization: { taxInfo: { legalName: contains(query.q) } } },
      ],
    });
  }
  if (query.status) and.push(orgInvoiceStatusWhere(query.status));
  if (query.month) {
    and.push(orgInvoiceMonthWhere(istMonthRange(query.month)));
  }
  return and.length > 0 ? { AND: and } : {};
}
