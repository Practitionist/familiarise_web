/** What the Billing pages read, parsed. */
import { z } from "zod";

import { getJson, orgApi } from "@/lib/dashboard/org-commerce/request";

const funding = z.enum(["PERSONAL", "WALLET", "INVOICE", "LICENSE"]);

export const billingSummarySchema = z.object({
  walletFrozen: z.boolean().default(false),
  dunningSuspended: z.boolean().default(false),
  /** Wallet money on hold while the bank decides about a top-up. */
  walletHeldPaise: z.number().default(0),
  walletPracticePaise: z.number().default(0),
  /** Why a lost dispute pauses new bookings: what is owed again, or an amount the bank has not given. */
  disputePause: z
    .object({
      walletPaise: z.number(),
      invoiceNumbers: z.array(z.string()),
      awaitingAmount: z.boolean(),
    })
    .nullable()
    .default(null),
  fundingSource: funding.nullable(),
  monthToDate: z.object({ net: z.number(), paymentCount: z.number() }),
  outstanding: z.object({ amount: z.number(), invoiceCount: z.number() }),
  /** Credit earlier invoices left; the next one uses it by itself. */
  unusedCreditPaise: z.number().default(0),
  nextToPay: z
    .object({
      id: z.string(),
      invoiceNumber: z.string(),
      status: z.enum(["ISSUED", "OVERDUE"]),
      dueDate: z.string(),
      amountPaise: z.number(),
    })
    .nullable()
    .default(null),
  /** Null is no limit. */
  creditLimitPaise: z.number().nullable().default(null),
  creditUsedPaise: z.number().nullable().default(null),
  pendingCharges: z
    .object({ amount: z.number(), paymentCount: z.number() })
    .nullable()
    .default(null),
  walletLeftPaise: z.number().default(0),
  memberPaid: z.boolean().default(false),
  invoiceAddressProblem: z.string().nullable().default(null),
  licenseContract: z
    .object({
      id: z.string(),
      effectiveTo: z.string().nullable(),
      autoRenew: z.boolean(),
      subscription: z
        .object({
          model: z.enum(["PER_SEAT", "FLAT_FEE"]),
          cycle: z.enum(["MONTHLY", "QUARTERLY", "ANNUAL"]),
          flatFeePaise: z.number().nullable(),
          /** Sent only to a role that reads contracts. */
          ratePerSeatPaise: z.number().nullish(),
          activeSeatCount: z.number().optional(),
          currentCycleStart: z.string(),
          currentCycleEnd: z.string(),
          nextInvoiceAt: z.string(),
        })
        .nullable(),
    })
    .nullable()
    .default(null),
});
export type BillingSummary = z.output<typeof billingSummarySchema>;

const invoiceStatus = z.enum([
  "DRAFT",
  "ISSUED",
  "PAID",
  "OVERDUE",
  "VOID",
  "CANCELLED",
  "REFUNDED",
]);
export type OrgInvoiceStatus = z.output<typeof invoiceStatus>;

const orgInvoiceSchema = z.object({
  id: z.string(),
  invoiceNumber: z.string(),
  totalPaise: z.number(),
  outstandingPaise: z.number(),
  status: invoiceStatus,
  /** Its credit notes settled it and no money came for it. */
  settledByCreditNote: z.boolean().default(false),
  issuedAt: z.string().nullable(),
  dueDate: z.string(),
  paidAt: z.string().nullable(),
  contractId: z.string().nullish(),
  billingCycleStart: z.string().nullish(),
  billingCycleEnd: z.string().nullish(),
});
export type OrgInvoice = z.output<typeof orgInvoiceSchema>;

const invoicesPage = z.object({
  data: z.array(orgInvoiceSchema),
  meta: z.object({
    total: z.number(),
    page: z.number(),
    perPage: z.number(),
    years: z.array(z.number()).default([]),
  }),
});

const creditUses = z
  .array(
    z.object({
      invoiceId: z.string(),
      invoiceNumber: z.string(),
      amountPaise: z.number(),
    }),
  )
  .default([]);

const invoiceDetailSchema = z.object({
  invoice: orgInvoiceSchema.extend({
    subtotalPaise: z.number(),
    igstPaise: z.number(),
    cgstPaise: z.number(),
    sgstPaise: z.number(),
    buyerLegalName: z.string().nullish(),
    buyerGstin: z.string().nullish(),
    buyerAddressLine1: z.string().nullish(),
    buyerAddressLine2: z.string().nullish(),
    buyerCity: z.string().nullish(),
    buyerRegion: z.string().nullish(),
    buyerPostalCode: z.string().nullish(),
    purchaseOrder: z.object({ poNumber: z.string() }).nullish(),
    lineGroups: z.array(
      z.object({
        key: z.string(),
        title: z.string().nullable(),
        programId: z.string().nullable(),
        sessions: z.number().nullable(),
        amountPaise: z.number(),
      }),
    ),
    contractTerm: z
      .object({
        effectiveFrom: z.string(),
        effectiveTo: z.string().nullable(),
      })
      .nullable(),
    /** Earlier invoices' credit that paid part of it, and its own credit that paid later ones. */
    creditTaken: creditUses,
    creditGiven: creditUses,
    /** The money that came for it, once it is settled with a credit note on it. */
    receivedPaise: z.number().nullish(),
    /** Its own credit that went back by bank transfer. */
    creditSent: z
      .array(
        z.object({
          amountPaise: z.number(),
          reference: z.string(),
          sentOn: z.string(),
        }),
      )
      .default([]),
    creditNotes: z.array(
      z.object({
        id: z.string(),
        creditNoteNumber: z.string(),
        totalPaise: z.number(),
        issuedAt: z.string().nullable(),
        reason: z.string().nullable(),
      }),
    ),
  }),
});
export type OrgInvoiceDetail = z.output<typeof invoiceDetailSchema>["invoice"];

export const billingKey = (orgId: string) => ["org-billing", orgId] as const;
export const invoicesKey = (orgId: string) =>
  ["org-billing-invoices", orgId] as const;
export const invoiceKey = (orgId: string, invoiceId: string) =>
  ["org-billing-invoices", orgId, "one", invoiceId] as const;

export const fetchBilling = (orgId: string): Promise<BillingSummary> =>
  getJson(orgApi(orgId, "billing"), billingSummarySchema);

export interface InvoiceFilters {
  page: number;
  state: string | null;
  year: string | null;
}

export function fetchInvoices(orgId: string, filters: InvoiceFilters) {
  const query = new URLSearchParams({ page: String(filters.page) });
  if (filters.state) query.set("state", filters.state);
  if (filters.year) query.set("year", filters.year);
  return getJson(
    orgApi(orgId, `billing-account/invoices?${query}`),
    invoicesPage,
  );
}

export const invoiceDetailUrl = (orgId: string, invoiceId: string) =>
  orgApi(orgId, `billing-account/invoices/${invoiceId}`);

export const fetchInvoiceDetail = async (
  orgId: string,
  invoiceId: string,
): Promise<OrgInvoiceDetail> =>
  (await getJson(invoiceDetailUrl(orgId, invoiceId), invoiceDetailSchema))
    .invoice;
