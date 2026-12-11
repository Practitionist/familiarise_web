/**
 * The tabs of the Organizations page and who is shown each. Pure: no Prisma client.
 */

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const ORGANIZATION_TABS = ["all", "needs-action", "leads"] as const;
export type OrganizationTab = (typeof ORGANIZATION_TABS)[number];

export const ORGANIZATION_TAB_LABEL: Record<OrganizationTab, string> = {
  all: "All",
  "needs-action": "Needs action",
  leads: "Leads",
};

/**
 * The tabs a viewer is shown. The two organisation lists are the page's own
 * grant. Leads follows `leads.manage`, the surface its routes require; a
 * hidden tab's routes refuse the viewer on their own.
 */
export function organizationTabs(
  can: (surface: BackofficeSurface) => boolean,
): OrganizationTab[] {
  const shown: Record<OrganizationTab, boolean> = {
    all: true,
    "needs-action": true,
    leads: can("leads.manage"),
  };
  return ORGANIZATION_TABS.filter((tab) => shown[tab]);
}
