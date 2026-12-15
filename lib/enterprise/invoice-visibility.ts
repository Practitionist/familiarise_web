import type { OrgRole, Prisma } from "@prisma/client";

import { hasOrgPermission } from "@/lib/auth/org-permissions";

/** A draft invoice is visible only to a role that manages billing. */
export function canSeeDraftInvoices(role: OrgRole): boolean {
  return hasOrgPermission({ role }, "billing.manage");
}

/**
 * The organisation invoices `role` may read: every one for a billing manager,
 * all but drafts for everyone else. The list, detail, PDF and CSV export all
 * filter through it.
 */
export function visibleInvoiceWhere(
  role: OrgRole,
): Prisma.OrganizationInvoiceWhereInput {
  return canSeeDraftInvoices(role) ? {} : { status: { not: "DRAFT" } };
}
