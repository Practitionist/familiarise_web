/**
 * What a licence still has to bill before its organisation closes. Nothing is
 * billed after that, so both closing doors refuse while any of it is open.
 */
import type { Prisma } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  readUnbilledRanges,
  type UnbilledRange,
} from "@/lib/payments/billing/used-licence";
import type { PrismaLike, Tx } from "@/lib/prisma";
import { formatInvoiceDate } from "@/lib/time/invoice-date";

export interface UnbilledLicence {
  /** Runs of days used before today with a price and no invoice, oldest first. */
  days: UnbilledRange[];
  /** Licence invoices written but never sent. */
  drafts: number;
  /** Its contract is still in force, so ending it bills the days. */
  inForce: boolean;
}

/** The licence's terms and how far it has been used by `now`; null when none has begun. */
export async function readLicenceUse(
  db: PrismaLike,
  organizationId: string,
  now: Date,
) {
  const sub = await db.billingSubscription.findFirst({
    where: { billingAccount: { ownerOrgId: organizationId } },
    include: { contract: { select: { status: true, effectiveTo: true } } },
  });
  if (!sub || sub.contract.status === "DRAFT") return null;
  // A licence ended by hand stopped before its term did.
  const ends = [now, sub.endsAt, sub.contract.effectiveTo].filter(
    (at) => at !== null,
  );
  return {
    sub,
    until: new Date(Math.min(...ends.map((at) => at.getTime()))),
  };
}

/** The days used, not on an invoice, and what they cost, oldest first. Reads only. */
export async function readOpenLicence(
  db: PrismaLike,
  organizationId: string,
  now: Date,
): Promise<UnbilledRange[]> {
  const use = await readLicenceUse(db, organizationId, now);
  return use ? readUnbilledRanges(db, use.sub, use.until) : [];
}

/** A draft that bills licence days: it holds a closing up, and is sent while suspended. */
export const LICENCE_DRAFT = {
  status: "DRAFT",
  contractId: { not: null },
  billingCycleStart: { not: null },
  billingCycleEnd: { not: null },
  // Without one, the days it names are no licence's.
  billingAccount: { subscription: { isNot: null } },
} as const satisfies Prisma.OrganizationInvoiceWhereInput;

/**
 * Holds the billing clock as the licence job does. The closing doors and the
 * platform's invoice doors take it before the organisation's row, so one waits
 * for the other and then reads what it did.
 */
export const holdLicence = (tx: Tx, organizationId: string, now: Date) =>
  tx.billingSubscription.updateMany({
    where: { billingAccount: { ownerOrgId: organizationId } },
    data: { updatedAt: now },
  });

export async function readUnbilledLicence(
  tx: Tx,
  organizationId: string,
  now: Date,
): Promise<UnbilledLicence> {
  await holdLicence(tx, organizationId, now);
  const drafts = await tx.organizationInvoice.count({
    where: { ...LICENCE_DRAFT, organizationId, totalPaise: { gt: 0 } },
  });
  const use = await readLicenceUse(tx, organizationId, now);
  return {
    days: use ? await readUnbilledRanges(tx, use.sub, use.until) : [],
    drafts,
    inForce: use?.sub.contract.status === "ACTIVE",
  };
}

/** "1 Jan 2027 to 12 Jan 2027 (₹1,200 before GST)", each run of days. */
export const openLicenceText = (days: UnbilledRange[]): string =>
  days
    .map((range) => {
      const lastDay = formatInvoiceDate(range.lastDay);
      return `${formatInvoiceDate(range.from)} to ${lastDay} (${rupees(range.subtotalPaise)} before GST)`;
    })
    .join("; ");

/** The back office's closing door: refuses with what is unbilled and how to bill it. */
export async function assertLicenceBilled(
  tx: Tx,
  organizationId: string,
  now: Date,
): Promise<void> {
  const { days, drafts, inForce } = await readUnbilledLicence(
    tx,
    organizationId,
    now,
  );
  if (days.length === 0 && drafts === 0) return;
  if (days.length === 0) {
    const waiting =
      drafts === 1 ? "a licence invoice is" : `${drafts} licence invoices are`;
    throw new OpsRefusal(
      "LICENCE_INVOICE_DRAFT",
      `This organisation can’t close yet: ${waiting} still a draft, so the days on it aren’t billed. Issue it, then close. If it can’t be issued, check for a purchase order that covers it and a complete registered address.`,
    );
  }
  const raise =
    days.length === 1
      ? "raise an invoice that names the contract and those days"
      : "raise an invoice for each of these, naming the contract and its days";
  const how = inForce
    ? `Ask its owner to end the licence contract, which invoices them, or ${raise}.`
    : `First ${raise}.`;
  throw new OpsRefusal(
    "LICENCE_DAYS_NOT_BILLED",
    `This organisation can’t close yet. Licence days aren’t billed: ${openLicenceText(days)}. ${how}`,
  );
}
