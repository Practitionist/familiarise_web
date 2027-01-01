/**
 * Whom the back office may invoice. A suspended organisation is sent only its
 * licence: a new invoice for what the server says is owed, or a draft of days
 * that are over, which was checked when it was made.
 */
import type { OrgStatus } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { istDayStart } from "@/lib/compliance/ist-period";
import {
  holdLicence,
  LICENCE_DRAFT,
  openLicenceText,
  readLicenceUse,
} from "@/lib/enterprise/licence-closing";
import { readUnbilledRanges } from "@/lib/payments/billing/used-licence";
import type { Tx } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (at: Date | null) => at && istDayStart(at).getTime();

interface PlatformInvoice {
  orgId: string;
  invoiceId: string;
}

/**
 * The organisation's status under the locks a closing takes, so a closing that
 * got there first is seen, and one that comes later waits. Read it last: a
 * refusal rolls back the invoice this transaction has just written.
 */
async function heldStatus(tx: Tx, orgId: string): Promise<OrgStatus | null> {
  await holdLicence(tx, orgId, new Date());
  const [org] = await tx.$queryRaw<
    { status: OrgStatus; canSponsor: boolean }[]
  >`
    SELECT "status"::text AS "status", "canSponsor" FROM "Organization"
    WHERE "id" = ${orgId}::uuid FOR SHARE`;
  if (!org) return null;
  // A suspended one is billed for its licence even once it stopped sponsoring.
  return org.canSponsor || org.status === "SUSPENDED" ? org.status : null;
}

const notInvoiceable = (message: string) =>
  new OpsRefusal("ORG_NOT_INVOICEABLE", message);

/** Refuses the invoice just raised unless the organisation is active, or is suspended and owes exactly it. */
export async function assertMayRaise(
  tx: Tx,
  { orgId, invoiceId }: PlatformInvoice,
): Promise<void> {
  const status = await heldStatus(tx, orgId);
  if (status === "ACTIVE") return;
  if (status !== "SUSPENDED") {
    throw notInvoiceable(
      "Only an active, sponsoring organization can be invoiced.",
    );
  }
  const invoice = await tx.organizationInvoice.findFirstOrThrow({
    where: { id: invoiceId, organizationId: orgId },
    select: {
      contractId: true,
      billingCycleStart: true,
      billingCycleEnd: true,
      subtotalPaise: true,
    },
  });
  const use = await readLicenceUse(tx, orgId, new Date());
  const owed = use
    ? await readUnbilledRanges(tx, use.sub, use.until, invoiceId)
    : [];
  // A part of a run is refused: the rest could then be priced at less, or nothing.
  const exact = owed.some(
    (run) =>
      dayOf(run.from) === dayOf(invoice.billingCycleStart) &&
      run.lastDay.getTime() + DAY_MS === dayOf(invoice.billingCycleEnd) &&
      run.subtotalPaise === invoice.subtotalPaise,
  );
  if (exact && use?.sub.contractId === invoice.contractId) return;
  throw notInvoiceable(
    owed.length === 0
      ? "This organisation is suspended, so it can only be invoiced for what its licence owes, and it owes nothing now."
      : `This organisation is suspended, so it can only be invoiced for what its licence owes: ${openLicenceText(owed)}. Raise one invoice for each, with all of its days and that amount.`,
  );
}

/** Refuses the draft just issued unless the organisation is active or verifying, or is suspended and it bills licence days that are over. */
export async function assertMayIssue(
  tx: Tx,
  { orgId, invoiceId }: PlatformInvoice,
): Promise<void> {
  const status = await heldStatus(tx, orgId);
  if (status === "ACTIVE" || status === "PENDING_VERIFICATION") return;
  if (status !== "SUSPENDED") {
    throw notInvoiceable(
      "Only an active or verifying sponsoring organization can be invoiced.",
    );
  }
  const { status: _issued, ...licence } = LICENCE_DRAFT;
  const over = await tx.organizationInvoice.count({
    where: {
      ...licence,
      id: invoiceId,
      organizationId: orgId,
      billingCycleEnd: { lt: new Date(istDayStart().getTime() + DAY_MS) },
    },
  });
  if (over === 0) {
    throw notInvoiceable(
      "This organisation is suspended, so only a licence invoice can be sent, once its last day is over.",
    );
  }
}
