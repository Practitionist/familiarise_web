/**
 * What a licence still has to bill before its organisation closes. Nothing is
 * billed after that, so both closing doors refuse while any of it is open.
 */
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { rupees } from "@/lib/dashboard/org-commerce/days";
import { readUsedLicence } from "@/lib/payments/billing/used-licence";
import type { Tx } from "@/lib/prisma";
import { formatInvoiceDate } from "@/lib/time/invoice-date";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface UnbilledLicence {
  /** Days used before today with a price and no invoice; null when there are none. */
  days: { from: Date; lastDay: Date; subtotalPaise: number } | null;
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
    return { days: null, drafts, inForce: false };
  }
  // A licence ended by hand stopped before its term did.
  const ends = [now, sub.endsAt, sub.contract.effectiveTo].filter(
    (at) => at !== null,
  );
  const used = await readUsedLicence(
    tx,
    sub,
    new Date(Math.min(...ends.map((at) => at.getTime()))),
  );
  return {
    days:
      used && used.subtotalPaise > 0
        ? {
            from: used.from,
            lastDay: new Date(used.to.getTime() - DAY_MS),
            subtotalPaise: used.subtotalPaise,
          }
        : null,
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
  if (!days && drafts === 0) return;
  const suspended =
    org.status === "SUSPENDED"
      ? " Reactivate it first, because a suspended organisation can’t be invoiced."
      : "";
  if (!days) {
    throw new OpsRefusal(
      "LICENCE_INVOICE_DRAFT",
      `This organisation can’t close yet: ${drafts === 1 ? "a licence invoice is" : `${drafts} licence invoices are`} still a draft, so the days on it aren’t billed. Issue it, then close.${suspended}`,
    );
  }
  const raise = "raise an invoice that names the contract and those days";
  throw new OpsRefusal(
    "LICENCE_DAYS_NOT_BILLED",
    `This organisation can’t close yet: licence days used between ${formatInvoiceDate(days.from)} and ${formatInvoiceDate(days.lastDay)} aren’t billed (${rupees(days.subtotalPaise)} before GST). ${
      inForce
        ? `Ask its owner to end the licence contract, which invoices them, or ${raise}.`
        : `First ${raise}.`
    }${suspended}`,
  );
}
