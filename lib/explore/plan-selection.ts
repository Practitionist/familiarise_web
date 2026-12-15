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

/**
 * The first selection from `?tab=consultation|mentorship&plan=<id>`. A plan id
 * this expert doesn't sell, or an unknown tab, falls back to the first plan
 * and the default tab.
 */
export function initialPlanSelection(
  query: QueryReader | null,
  consultationIds: readonly string[],
  mentorshipIds: readonly string[],
): PlanSelection {
  const plan = query?.get("plan") ?? null;
  const known = (ids: readonly string[]) =>
    plan && ids.includes(plan) ? plan : (ids[0] ?? "");
  return {
    tab: pickTab(query, plan, consultationIds, mentorshipIds),
    consultationPlanId: known(consultationIds),
    mentorshipPlanId: known(mentorshipIds),
  };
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
