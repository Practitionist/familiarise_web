/** Whom the back office may invoice, and a suspended organisation only for its licence. */
import type { OrgStatus } from "@prisma/client";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import { istDayStart } from "@/lib/compliance/ist-period";
import type { Tx } from "@/lib/prisma";

const DAY_MS = 24 * 60 * 60 * 1000;

interface NamedDays {
  contractId?: string | null;
  billingCycleStart?: Date | null;
  billingCycleEnd?: Date | null;
}

/** Whether it names the contract the licence is, or was, on and days that have begun. */
async function namesLicenceDays(
  tx: Tx,
  orgId: string,
  { contractId, billingCycleStart, billingCycleEnd }: NamedDays,
): Promise<boolean> {
  if (!contractId || !billingCycleStart || !billingCycleEnd) return false;
  const tomorrow = istDayStart().getTime() + DAY_MS;
  if (istDayStart(billingCycleEnd).getTime() > tomorrow) return false;
  const licensed = await tx.contract.count({
    where: {
      id: contractId,
      organizationId: orgId,
      OR: [
        { subscription: { isNot: null } },
        // A licence moves to the contract that replaces its own.
        {
          supersededByContractId: { not: null },
          billingAccount: { subscription: { isNot: null } },
        },
      ],
    },
  });
  return licensed > 0;
}

export async function assertPlatformMayInvoice(
  tx: Tx,
  orgId: string,
  /** The statuses invoiced for anything. */
  statuses: OrgStatus[],
  days: NamedDays,
): Promise<void> {
  const org = await tx.organization.findUnique({
    where: { id: orgId },
    select: { status: true, canSponsor: true },
  });
  if (!org) {
    throw new OpsRefusal(
      "ORGANIZATION_NOT_FOUND",
      "No organization with that id.",
      404,
    );
  }
  if (org.canSponsor && statuses.includes(org.status)) return;
  if (org.canSponsor && org.status === "SUSPENDED") {
    if (await namesLicenceDays(tx, orgId, days)) return;
    throw new OpsRefusal(
      "ORG_NOT_INVOICEABLE",
      "This organisation is suspended, so it can only be invoiced for licence days it has used. Name the first and last licence day.",
    );
  }
  throw new OpsRefusal(
    "ORG_NOT_INVOICEABLE",
    statuses.includes("PENDING_VERIFICATION")
      ? "Only an active or verifying sponsoring organization can be invoiced."
      : "Only an active, sponsoring organization can be invoiced.",
  );
}
