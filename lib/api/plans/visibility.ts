/**
 * Shared visibility filter for plan-marketplace endpoints (#726).
 *
 * Org-owned plans (ConsultationPlan / SubscriptionPlan / WebinarPlan /
 * ClassPlan with `organizationId` set) carry an `OrgPlanVisibility`
 * enum that decides whether they're discoverable on `/explore/**` and
 * the public plan list APIs:
 *
 *   PUBLIC          — visible everywhere (default for personal plans).
 *   ORG_AND_PUBLIC  — discoverable AND surfaced to org members.
 *   ORG_ONLY        — only org members see it; the marketplace MUST
 *                     filter it out.
 *
 * Every public-facing plan list endpoint should compose this filter
 * into its `where` clause. An org-internal catalog endpoint should NOT
 * use this helper — those endpoints accept `ORG_ONLY` for the viewer's
 * own org by design.
 *
 * Why a helper rather than inline checks: a dropped or mistyped filter
 * on any one of the four marketplace surfaces becomes a tenant-private
 * catalog leak (the bug class #726 was filed to prevent). Routing every
 * public surface through one constant keeps the gate auditable.
 */

import { sellingOwnerWhere } from "@/lib/digital-products/seller";
import type {
  ConsultantVerificationStatus,
  OfferingPlanStatus,
  OrgPlanVisibility,
  Prisma,
} from "@prisma/client";
import {
  isPublicExpertProfile,
  publicExpertProfileWhere,
} from "@/lib/profiles/public-profile";
import { publicCacheHeaders } from "@/lib/api/cdn-cache";

/**
 * Visibility values that are safe to show on the public marketplace.
 * Used as a Prisma `where: { visibility: { in: ... } }` filter.
 */
export const MARKETPLACE_VISIBILITY: OrgPlanVisibility[] = [
  "PUBLIC",
  "ORG_AND_PUBLIC",
];

/**
 * Convenience filter object — spread into any plan-list `where`:
 *
 *   const where = {
 *     ...other filters,
 *     ...marketplaceVisibilityWhere(),
 *   };
 */
export function marketplaceVisibilityWhere() {
  return { visibility: { in: MARKETPLACE_VISIBILITY } } as const;
}

/**
 * Full discovery filter: publicly visible AND not withdrawn from sale.
 *
 * This used to apply only to WebinarPlan and ClassPlan, because they were the
 * only models with an `archivedAt` column and Prisma rejects a filter naming a
 * column the model lacks. ConsultationPlan and SubscriptionPlan now carry it
 * too, so this is the correct filter for all four and
 * `marketplaceVisibilityWhere()` is the narrower one — use it only where
 * archived rows are deliberately in scope.
 *
 * Archived means withdrawn from sale. The row is kept because it carries the
 * terms of every booking made against it, and because the plan FK chain
 * cascades to Appointment and Payment — see the catalog DELETE handler.
 */
export function eventPlanDiscoverableWhere() {
  return {
    visibility: { in: MARKETPLACE_VISIBILITY },
    archivedAt: null,
  } as const;
}

/**
 * #1527 Q4 — the discovery filter for ConsultationPlan and SubscriptionPlan,
 * the only plan models with a draft state. Webinar and class drafts live on
 * `Webinar.status` / `Class.status`, which is why `eventPlanDiscoverableWhere()`
 * stays unchanged for them.
 */
export function oneOnOnePlanDiscoverableWhere() {
  return {
    ...eventPlanDiscoverableWhere(),
    status: "PUBLISHED",
  } as const;
}

/**
 * #1527 Q4 — `where` for the 1:1 and subscription list GETs. The owner's
 * planner reads its own plans through them, so the owner keeps drafts and the
 * archived rows it restores from; every other viewer gets the discovery filter.
 */
export function oneOnOnePlanListWhere(
  consultantId: string | null,
  viewerConsultantProfileId: string | null | undefined,
) {
  const isOwner = !!consultantId && consultantId === viewerConsultantProfileId;
  return {
    ...(consultantId ? { consultantProfileId: consultantId } : {}),
    // Only the owner sees plans while their profile is unverified or deleted.
    ...(isOwner
      ? marketplaceVisibilityWhere()
      : {
          ...oneOnOnePlanDiscoverableWhere(),
          consultantProfile: publicExpertProfileWhere,
        }),
  };
}

/** Every query key the 1:1 and subscription list GETs read. */
const ONE_ON_ONE_LIST_QUERY = ["page", "limit", "consultantId"] as const;

/**
 * #1527 Q4 — a list filtered to one consultant may be the owner's view with
 * drafts in it, so it is never shared. The unfiltered list is, keyed on every
 * query it reads so no page or filter is answered with another's entry.
 */
export function oneOnOnePlanListCacheHeaders(
  consultantId: string | null,
): Record<string, string> {
  return consultantId
    ? { "Cache-Control": "private, no-store" }
    : publicCacheHeaders({
        sMaxAge: 60,
        staleWhileRevalidate: 300,
        varyQuery: ONE_ON_ONE_LIST_QUERY,
      });
}

/**
 * #1527 Q4 — why a plan cannot be sold right now, or null when it can. Only
 * new sales call this; existing bookings and their pay-links never do, so
 * unpublishing a plan cannot strand an approved request.
 */
export function planSaleRefusal(plan: {
  status?: OfferingPlanStatus | null;
}): "PLAN_NOT_PUBLISHED" | null {
  return plan.status === "DRAFT" ? "PLAN_NOT_PUBLISHED" : null;
}

/**
 * Gate for a PLAN DETAIL PAGE, which is reached by id rather than by listing.
 *
 * The list surfaces all compose `marketplaceVisibilityWhere()`, but the four
 * detail pages fetched by primary key and filtered on nothing — so an
 * `ORG_ONLY` plan was fully readable by anyone holding its id, and an archived
 * one still rendered a working page. That is the #726 leak class arriving
 * through the back door, and it predated the two new detail routes.
 *
 * A plan is viewable when it is not archived AND either it is publicly visible
 * or the viewer is an ACTIVE member of the org that owns it. Membership is the
 * only thing that can widen it — being the authoring consultant is deliberately
 * NOT enough, because the consultant already reads their own plans through the
 * planner, which is org-internal by design.
 */
export async function isPlanViewable(
  plan: {
    visibility: OrgPlanVisibility;
    organizationId: string | null;
    archivedAt?: Date | null;
    /**
     * The plan's authoring consultant. Present only where the caller loaded it;
     * absent keeps the previous behaviour exactly.
     */
    consultantProfileId?: string | null;
    /** #1527 Q4 — present on 1:1 and subscription plans only. */
    status?: OfferingPlanStatus | null;
    /** The owner's public facts; null for an ownerless webinar or class plan. */
    consultantProfile: {
      verificationStatus: ConsultantVerificationStatus;
      deletedAt: Date | null;
    } | null;
  } | null,
  viewerUserId: string | null | undefined,
  findActiveMembership: (args: {
    userId: string;
    organizationId: string;
  }) => Promise<boolean>,
  /**
   * The viewer's own consultant profile, when they have one.
   *
   * This is the owner-preview arm: an author may open their own unpublished or
   * archived offering at its REAL detail URL, so "preview" is the actual page
   * rather than a second renderer that can drift from it. It deliberately does
   * NOT widen anything for anyone else — a non-owner still gets a 404.
   */
  viewerConsultantProfileId?: string | null,
): Promise<boolean> {
  if (!plan) return false;

  const isOwner =
    !!viewerConsultantProfileId &&
    !!plan.consultantProfileId &&
    plan.consultantProfileId === viewerConsultantProfileId;
  if (isOwner) return true;

  // An unverified or deleted expert's plan, like a draft, is visible to its author only.
  if (plan.consultantProfile && !isPublicExpertProfile(plan.consultantProfile))
    return false;
  if (planSaleRefusal(plan)) return false;
  if (plan.archivedAt) return false;
  if (MARKETPLACE_VISIBILITY.includes(plan.visibility)) return true;
  if (!plan.organizationId || !viewerUserId) return false;
  return findActiveMembership({
    userId: viewerUserId,
    organizationId: plan.organizationId,
  });
}

/**
 * The discovery filter for DigitalProduct: publicly visible, on sale, not
 * taken down, and owned by someone who may sell it now (`sellingOwnerWhere`).
 * Archived and draft products stay off every public surface.
 */
export function digitalProductDiscoverableWhere(): Prisma.DigitalProductWhereInput {
  return {
    visibility: { in: MARKETPLACE_VISIBILITY },
    status: "PUBLISHED",
    takenDownAt: null,
    AND: [sellingOwnerWhere()],
  };
}
