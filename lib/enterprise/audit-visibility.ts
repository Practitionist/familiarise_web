import type { OrgRole, OrgAuditCategory, Prisma } from "@prisma/client";

import { hasOrgPermission } from "@/lib/auth/org-permissions";

import { AUDIT_ACTIONS } from "./audit-actions";
import { canSeeDraftInvoices } from "./invoice-visibility";

/**
 * #1527 audit split — which OrgAuditLog rows each role may read. Money rows
 * (wallet, invoice, payout, contract terms, the finance webhook integration,
 * and rate-card edits filed under PROGRAM) carry amounts in their
 * descriptions and details, so `audit.read.ops` alone never sees them and
 * `audit.read.money` alone sees only them. The Audit page, its CSV export and
 * the Home activity feed all filter through this one scope.
 */
export const AUDIT_MONEY_CATEGORIES: readonly OrgAuditCategory[] = [
  "CONTRACT",
  "WALLET",
  "INVOICE",
  "PAYOUT",
  "WEBHOOK",
];

const MONEY_ACTIONS_IN_OPS_CATEGORIES: readonly string[] = [
  AUDIT_ACTIONS.PROGRAM.RATE_CARD_BUMPED,
];

const MONEY_ROW: Prisma.OrgAuditLogWhereInput = {
  OR: [
    { category: { in: [...AUDIT_MONEY_CATEGORIES] } },
    { action: { in: [...MONEY_ACTIONS_IN_OPS_CATEGORIES] } },
  ],
};

// A draft invoice's generation row names the draft, so it follows draft visibility.
const DRAFT_INVOICE_ROW: Prisma.OrgAuditLogWhereInput = {
  action: AUDIT_ACTIONS.INVOICE.INVOICE_GENERATED,
  details: { path: ["status"], equals: "DRAFT" },
};

/**
 * Prisma filter for the rows `role` may read: `{}` for both grants, the
 * money or non-money half for one, `null` when the role reads no audit rows.
 * A role that cannot see draft invoices never reads a draft's generation row.
 */
export function auditRowScope(
  role: OrgRole,
): Prisma.OrgAuditLogWhereInput | null {
  const ops = hasOrgPermission({ role }, "audit.read.ops");
  const money = hasOrgPermission({ role }, "audit.read.money");
  const hideDrafts = money && !canSeeDraftInvoices(role);
  if (ops && money) return hideDrafts ? { NOT: DRAFT_INVOICE_ROW } : {};
  if (money) {
    return hideDrafts
      ? { AND: [MONEY_ROW, { NOT: DRAFT_INVOICE_ROW }] }
      : MONEY_ROW;
  }
  if (ops) return { NOT: MONEY_ROW };
  return null;
}

/** Category filter options a role can usefully pick on the Audit page. */
export function visibleAuditCategories(
  role: OrgRole,
  all: readonly OrgAuditCategory[],
): OrgAuditCategory[] {
  const ops = hasOrgPermission({ role }, "audit.read.ops");
  const money = hasOrgPermission({ role }, "audit.read.money");
  return all.filter((category) =>
    AUDIT_MONEY_CATEGORIES.includes(category) ? money : ops,
  );
}

/** The Who filter's one value for every platform admin, who act through a stub id with no membership. */
export const PLATFORM_ACTOR = "platform";
export const PLATFORM_ACTOR_PREFIX = "__admin_stub_";

export function auditActorWhere(actorId: string): Prisma.OrgAuditLogWhereInput {
  return actorId === PLATFORM_ACTOR
    ? { actorOrgMembershipId: { startsWith: PLATFORM_ACTOR_PREFIX } }
    : { actorOrgMembershipId: actorId };
}
