import { z } from "zod";

/** The two kinds of 1:1 plan an expert sells, as the profile URL names them. */
export const serviceTabSchema = z.enum(["consultation", "mentorship"]);
export type ServiceTab = z.infer<typeof serviceTabSchema>;

/** Which 1:1 plan the profile shows: the plan switcher and the pricing sidebar share it. */
interface PlanSelection {
  tab: ServiceTab;
  consultationPlanId: string;
  mentorshipPlanId: string;
}

interface QueryReader {
  get(name: string): string | null;
}

function pickTab(
  query: QueryReader | null,
  plan: string | null,
  consultationIds: readonly string[],
  mentorshipIds: readonly string[],
): ServiceTab {
  const has = { consultation: consultationIds, mentorship: mentorshipIds };
  const asked = serviceTabSchema.safeParse(query?.get("tab"));
  if (asked.success && has[asked.data].length > 0) return asked.data;
  if (plan && mentorshipIds.includes(plan)) return "mentorship";
  if (plan && consultationIds.includes(plan)) return "consultation";
  // A trial link opens the mentorship dialog, so it lands on that tab.
  if (query?.get("action") === "trial" && mentorshipIds.length > 0) {
    return "mentorship";
  }
  return consultationIds.length > 0 ? "consultation" : "mentorship";
}

/** The last plan the viewer chose of each kind, kept for the kind the URL doesn't name. */
export interface RememberedPlans {
  consultation?: string;
  mentorship?: string;
}

/**
 * The selection `?tab=consultation|mentorship&plan=<id>` names. A plan id this
 * expert doesn't sell, or an unknown tab, falls back to the remembered plan,
 * then the first plan, and the default tab.
 */
export function planSelection(
  query: QueryReader | null,
  consultationIds: readonly string[],
  mentorshipIds: readonly string[],
  remembered: RememberedPlans = {},
): PlanSelection {
  const plan = query?.get("plan") ?? null;
  const known = (ids: readonly string[], fallback?: string) => {
    if (plan && ids.includes(plan)) return plan;
    if (fallback && ids.includes(fallback)) return fallback;
    return ids[0] ?? "";
  };
  return {
    tab: pickTab(query, plan, consultationIds, mentorshipIds),
    consultationPlanId: known(consultationIds, remembered.consultation),
    mentorshipPlanId: known(mentorshipIds, remembered.mentorship),
  };
}

/** The current URL with the selection written in, every other parameter kept. */
export function withPlanSelection(
  pathname: string,
  search: string,
  tab: ServiceTab,
  planId: string,
): string {
  const query = new URLSearchParams(search);
  query.set("tab", tab);
  query.set("plan", planId);
  return `${pathname}?${query.toString()}`;
}

/** The expert profile with this plan's trial booking open. */
export function trialBookingHref(
  expertProfileId: string,
  mentorshipPlanId: string,
): string {
  const query = new URLSearchParams({
    action: "trial",
    plan: mentorshipPlanId,
  });
  return `/explore/experts/${expertProfileId}?${query.toString()}`;
}

/** The expert profile with one plan preselected in the switcher and the sidebar. */
export function expertPlanHref(
  expertProfileId: string,
  tab: ServiceTab,
  planId: string,
): string {
  const query = new URLSearchParams({ tab, plan: planId });
  return `/explore/experts/${expertProfileId}?${query.toString()}`;
}
