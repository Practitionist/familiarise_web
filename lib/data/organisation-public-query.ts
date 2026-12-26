/** Who and what the public organisation pages may show: the gates of the profile, plan and product pages. */

import {
  eventPlanDiscoverableWhere,
  digitalProductDiscoverableWhere,
  oneOnOnePlanDiscoverableWhere,
} from "@/lib/api/plans/visibility";
import { publicExpertProfileWhere } from "@/lib/profiles/public-profile";

export const LISTED_ORGANISATION_WHERE = {
  isPublic: true,
  status: "ACTIVE",
  deletedAt: null,
} as const;

/** The members an organisation's public pages count and show. */
export const LISTED_EXPERT_MEMBERSHIP_WHERE = {
  persona: "EXPERT",
  status: "ACTIVE",
  expertProfile: publicExpertProfileWhere,
} as const;

export const MEMBERSHIP_ORDER: { createdAt?: "asc"; id?: "asc" }[] = [
  { createdAt: "asc" },
  { id: "asc" },
];

/** A person's one-to-one calls a visitor can book, cheapest first. */
export function bookableCallsQuery() {
  return {
    where: oneOnOnePlanDiscoverableWhere(),
    orderBy: [{ pricePaise: "asc" as const }, { id: "asc" as const }],
  };
}

/** The organisation's own one-to-one and mentorship plans, only with a listed expert. */
export function orgOneOnOnePlanWhere() {
  return {
    ...oneOnOnePlanDiscoverableWhere(),
    expertProfile: publicExpertProfileWhere,
  };
}

/** The organisation's own classes and webinars; one with no expert has nobody to check. */
export function orgEventPlanWhere() {
  return {
    ...eventPlanDiscoverableWhere(),
    OR: [
      { expertProfileId: null },
      { expertProfile: publicExpertProfileWhere },
    ],
  };
}

export function orgProductWhere() {
  return { ...digitalProductDiscoverableWhere(), expertProfileId: null };
}
