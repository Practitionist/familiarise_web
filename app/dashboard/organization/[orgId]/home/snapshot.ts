import type { OrgAnalyticsPayload } from "@/lib/data/org-analytics";
import type { OrgActivationSnapshot } from "@/lib/enterprise/org-activation";

/** The analytics payload as the pure activation model reads it. */
export function toSnapshot(data: OrgAnalyticsPayload): OrgActivationSnapshot {
  return {
    ...data.activation,
    status: data.status,
    canSponsor: data.capabilities.canSponsor,
    canHost: data.capabilities.canHost,
    memberCount: data.members.total,
    activeProgramCount: data.programs.active,
    activeAssignmentCount: data.programs.activeAssignments,
    pastDueInvoiceCount: data.invoices?.pastDueCount ?? 0,
    walletBalancePaise: data.wallet?.balancePaise ?? null,
    walletMinBalancePaise: data.wallet?.minBalancePaise ?? null,
  };
}
