/**
 * The organisation page's tabs and the body of each list tab as Zod schemas,
 * shared by the readers that build them and the tabs that parse them.
 * Client-safe: no Prisma client, only its enums.
 */

import {
  AppointmentsType,
  ContractStatus,
  MemberStatus,
  OrgInvoiceStatus,
  OrgRole,
  PaymentStatus,
  PayoutStatus,
} from "@prisma/client";
import { z } from "zod";

import { creditSentSchema, creditUseSchema } from "./invoice-list-schemas";

/** What `GET /api/admin/organizations/<id>/sections/<section>` reads, each on selection. */
export const ORG_SECTIONS = [
  "members",
  "bookings",
  "invoices",
  "payments",
  "payouts",
  "contracts",
] as const;
export type OrgSection = (typeof ORG_SECTIONS)[number];

/** The page's tabs, in order: the Overview, then one tab per section. */
export const ORG_DETAIL_TABS = ["overview", ...ORG_SECTIONS] as const;
export type OrgDetailTab = (typeof ORG_DETAIL_TABS)[number];

export const ORG_DETAIL_TAB_LABEL: Record<OrgDetailTab, string> = {
  overview: "Overview",
  members: "Members",
  bookings: "Bookings",
  invoices: "Invoices",
  payments: "Payments",
  payouts: "Payouts",
  contracts: "Contracts",
};

/** How many rows a list tab shows before its "See all" link. */
export const ORG_SECTION_ROWS = 10;

const instant = z.string();
const person = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

export const orgMembersSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      role: z.nativeEnum(OrgRole),
      status: z.nativeEnum(MemberStatus),
      joinedAt: instant,
      user: person,
    }),
  ),
});
export type OrgMemberRow = z.infer<typeof orgMembersSchema>["rows"][number];

export const orgBookingsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      type: z.nativeEnum(AppointmentsType),
      bookedAt: instant,
      /** The booking's first session; null when it has none. */
      sessionAt: instant.nullable(),
    }),
  ),
});
export type OrgBookingRow = z.infer<typeof orgBookingsSchema>["rows"][number];

export const orgInvoicesSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      invoiceNumber: z.string(),
      status: z.nativeEnum(OrgInvoiceStatus),
      totalPaise: z.number().int(),
      /** What it still owes, never below zero. */
      outstandingPaise: z.number().int().nonnegative(),
      /** Its credit notes settled it and no money came for it. */
      settledByCreditNote: z.boolean(),
      creditTaken: z.array(creditUseSchema),
      creditSent: z.array(creditSentSchema),
      currency: z.string(),
      /** Null while the invoice is a draft. */
      issuedAt: instant.nullable(),
      dueDate: instant,
    }),
  ),
});
export type OrgInvoiceRow = z.infer<typeof orgInvoicesSchema>["rows"][number];

export const orgPaymentsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number().int(),
      currency: z.string(),
      paymentStatus: z.nativeEnum(PaymentStatus),
      createdAt: instant,
      payer: person,
    }),
  ),
});
export type OrgPaymentRow = z.infer<typeof orgPaymentsSchema>["rows"][number];

export const orgPayoutsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      amountPaise: z.number().int(),
      currency: z.string(),
      status: z.nativeEnum(PayoutStatus),
      periodStart: instant,
      periodEnd: instant,
      createdAt: instant,
      /** When the payout was sent; null until it is. */
      processedAt: instant.nullable(),
    }),
  ),
});
export type OrgPayoutRow = z.infer<typeof orgPayoutsSchema>["rows"][number];

export const orgContractsSchema = z.object({
  rows: z.array(
    z.object({
      id: z.string(),
      status: z.nativeEnum(ContractStatus),
      effectiveFrom: instant,
      /** Null for a contract with no end date. */
      effectiveTo: instant.nullable(),
      signedAt: instant.nullable(),
      autoRenew: z.boolean(),
      paymentTermsDays: z.number().int(),
    }),
  ),
});
export type OrgContractRow = z.infer<typeof orgContractsSchema>["rows"][number];

export const ORG_SECTION_SCHEMAS = {
  members: orgMembersSchema,
  bookings: orgBookingsSchema,
  invoices: orgInvoicesSchema,
  payments: orgPaymentsSchema,
  payouts: orgPayoutsSchema,
  contracts: orgContractsSchema,
} satisfies Record<OrgSection, z.ZodTypeAny>;
