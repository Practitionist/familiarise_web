import type { z } from "zod";

import {
  ORG_SECTION_ROWS,
  type ORG_SECTION_SCHEMAS,
  type OrgSection,
} from "@/lib/backoffice/org-detail-schemas";
import { BOOKING_TITLE_SELECT, bookingTitleOf } from "@/lib/data/booking-title";
import {
  readCreditedSettlements,
  readCreditUses,
  outstandingPaiseByInvoice,
} from "@/lib/payments/billing/invoice-balance";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma from "@/lib/prisma";
import { invoiceNumberText } from "@/lib/payments/billing/draft-number";

/**
 * The organisation page's list tabs. Each is read when its tab is opened: the
 * ten newest rows, with an id tie-break.
 */

const TAKE = ORG_SECTION_ROWS;
const newestFirst = [{ createdAt: "desc" as const }, { id: "asc" as const }];
const PERSON = { select: { id: true, name: true, email: true } } as const;

type SectionBody<S extends OrgSection> = z.input<
  (typeof ORG_SECTION_SCHEMAS)[S]
>;

async function readMembers(orgId: string): Promise<SectionBody<"members">> {
  const rows = await prisma.orgMembership.findMany({
    relationLoadStrategy: "join",
    where: { organizationId: orgId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      role: true,
      status: true,
      createdAt: true,
      user: PERSON,
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      role: row.role,
      status: row.status,
      joinedAt: row.createdAt.toISOString(),
      user: row.user,
    })),
  };
}

async function readBookings(orgId: string): Promise<SectionBody<"bookings">> {
  const rows = await prisma.appointment.findMany({
    relationLoadStrategy: "join",
    where: { organizationId: orgId, deletedAt: null },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      ...BOOKING_TITLE_SELECT,
      createdAt: true,
      occurrences: {
        where: { deletedAt: null },
        orderBy: [{ startsAt: "asc" }, { id: "asc" }],
        take: 1,
        select: { startsAt: true },
      },
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      title: bookingTitleOf(row),
      type: row.appointmentType,
      bookedAt: row.createdAt.toISOString(),
      sessionAt: row.occurrences[0]?.startsAt.toISOString() ?? null,
    })),
  };
}

async function readInvoices(orgId: string): Promise<SectionBody<"invoices">> {
  const rows = await prisma.organizationInvoice.findMany({
    where: { organizationId: orgId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      invoiceNumber: true,
      status: true,
      totalPaise: true,
      issuedAt: true,
      dueDate: true,
    },
  });
  const owed = await outstandingPaiseByInvoice(prisma, rows);
  const creditOf = await readCreditUses(
    prisma,
    rows.map((row) => row.id),
  );
  const credited = await readCreditedSettlements(
    prisma,
    rows.map((row) => row.id),
  );
  return {
    rows: rows.map((row) => ({
      id: row.id,
      invoiceNumber: invoiceNumberText(row.invoiceNumber),
      status: row.status,
      totalPaise: Number(row.totalPaise),
      outstandingPaise: owed.get(row.id) ?? 0,
      settledByCreditNote: credited.get(row.id)?.byCreditNote ?? false,
      creditTaken: creditOf(row.id).taken,
      creditSent: creditOf(row.id).sent,
      currency: SETTLEMENT_CURRENCY,
      issuedAt: row.issuedAt?.toISOString() ?? null,
      dueDate: row.dueDate.toISOString(),
    })),
  };
}

async function readPayments(orgId: string): Promise<SectionBody<"payments">> {
  const rows = await prisma.payment.findMany({
    relationLoadStrategy: "join",
    where: { organizationId: orgId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      amountPaise: true,
      paymentStatus: true,
      createdAt: true,
      user: PERSON,
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      amountPaise: Number(row.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      paymentStatus: row.paymentStatus,
      createdAt: row.createdAt.toISOString(),
      payer: row.user,
    })),
  };
}

async function readPayouts(orgId: string): Promise<SectionBody<"payouts">> {
  const rows = await prisma.organizationPayout.findMany({
    where: { organizationId: orgId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      amountPaise: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      createdAt: true,
      processedAt: true,
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      amountPaise: Number(row.amountPaise),
      currency: SETTLEMENT_CURRENCY,
      status: row.status,
      periodStart: row.periodStart.toISOString(),
      periodEnd: row.periodEnd.toISOString(),
      createdAt: row.createdAt.toISOString(),
      processedAt: row.processedAt?.toISOString() ?? null,
    })),
  };
}

async function readContracts(orgId: string): Promise<SectionBody<"contracts">> {
  const rows = await prisma.contract.findMany({
    where: { organizationId: orgId },
    orderBy: newestFirst,
    take: TAKE,
    select: {
      id: true,
      status: true,
      effectiveFrom: true,
      effectiveTo: true,
      signedAt: true,
      autoRenew: true,
      paymentTermsDays: true,
    },
  });
  return {
    rows: rows.map((row) => ({
      id: row.id,
      status: row.status,
      effectiveFrom: row.effectiveFrom.toISOString(),
      effectiveTo: row.effectiveTo?.toISOString() ?? null,
      signedAt: row.signedAt?.toISOString() ?? null,
      autoRenew: row.autoRenew,
      paymentTermsDays: row.paymentTermsDays,
    })),
  };
}

const SECTION_READERS: {
  [S in OrgSection]: (orgId: string) => Promise<SectionBody<S>>;
} = {
  members: readMembers,
  bookings: readBookings,
  invoices: readInvoices,
  payments: readPayments,
  payouts: readPayouts,
  contracts: readContracts,
};

/** One list tab's body. */
export function readOrgSection<S extends OrgSection>(
  orgId: string,
  section: S,
): Promise<SectionBody<S>> {
  return SECTION_READERS[section](orgId);
}
