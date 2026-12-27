/**
 * What a licence still has to bill before its organisation closes. Nothing is
 * billed after that, so both closing doors refuse while any of it is open.
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import {
  readUnbilledRanges,
  type UnbilledRange,
} from "@/lib/payments/billing/used-licence";
import type { Tx } from "@/lib/prisma";
import { formatInvoiceDate } from "@/lib/time/invoice-date";

export interface UnbilledLicence {
  /** Runs of days used before today with a price and no invoice, oldest first. */
  days: UnbilledRange[];
  /** Licence invoices written but never sent. */
  drafts: number;
  /** Its contract is still in force, so ending it bills the days. */
  inForce: boolean;
}

export async function readUnbilledLicence(
  tx: Tx,
  organizationId: string,
  now: Date,
): Promise<UnbilledLicence> {
  const billingAccount = { ownerOrgId: organizationId };
  // Held as the licence job holds it, so a draft given back meanwhile is seen.
  await tx.billingSubscription.updateMany({
    where: { billingAccount },
    data: { updatedAt: now },
  });
  const drafts = await tx.organizationInvoice.count({
    where: {
      organizationId,
      status: "DRAFT",
      contractId: { not: null },
      billingCycleStart: { not: null },
      totalPaise: { gt: 0 },
    },
  });
  const sub = await tx.billingSubscription.findFirst({
    where: { billingAccount },
    include: { contract: { select: { status: true, effectiveTo: true } } },
  });
  if (!sub || sub.contract.status === "DRAFT") {
    return { days: [], drafts, inForce: false };
  }
  // A licence ended by hand stopped before its term did.
  const ends = [now, sub.endsAt, sub.contract.effectiveTo].filter(
    (at) => at !== null,
  );
  const until = new Date(Math.min(...ends.map((at) => at.getTime())));
  return {
    days: await readUnbilledRanges(tx, sub, until),
    drafts,
    inForce: sub.contract.status === "ACTIVE",
  };
}

/** The back office's closing door: refuses with what is unbilled and how to bill it. */
export async function assertLicenceBilled(
  tx: Tx,
  org: { id: string; status: string },
  now: Date,
): Promise<void> {
  const { days, drafts, inForce } = await readUnbilledLicence(tx, org.id, now);
  if (days.length === 0 && drafts === 0) return;
  const suspended =
    org.status === "SUSPENDED"
      ? " Reactivate it first, because a suspended organisation can’t be invoiced."
      : "";
  if (days.length === 0) {
    const waiting =
      drafts === 1 ? "a licence invoice is" : `${drafts} licence invoices are`;
    throw new OpsRefusal(
      "LICENCE_INVOICE_DRAFT",
      `This organisation can’t close yet: ${waiting} still a draft, so the days on it aren’t billed. Issue it, then close. If it can’t be issued, check for a purchase order that covers it and a complete registered address.${suspended}`,
    );
  }
  const ranges = days
    .map((range) => {
      const lastDay = formatInvoiceDate(range.lastDay);
      return `${formatInvoiceDate(range.from)} to ${lastDay} (${rupees(range.subtotalPaise)} before GST)`;
    })
    .join("; ");
  const raise =
    days.length === 1
      ? "raise an invoice that names the contract and those days"
      : "raise an invoice for each of these, naming the contract and its days";
  const how = inForce
    ? `Ask its owner to end the licence contract, which invoices them, or ${raise}.`
    : `First ${raise}.`;
  throw new OpsRefusal(
    "LICENCE_DAYS_NOT_BILLED",
    `This organisation can’t close yet. Licence days aren’t billed: ${ranges}. ${how}${suspended}`,
  );
}
