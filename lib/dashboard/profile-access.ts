import { notFound } from "next/navigation";

import { requireOnboarded } from "@/lib/auth-guard";
import {
  requirePersonalProfileAccess,
  type PersonalProfileAccess,
  type PersonalProfileKind,
} from "@/lib/auth/personal-dashboard-access";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";

/**
 * The guard of every layout in the two personal dashboard trees, so a page
 * that reads nothing itself is covered too. A missing profile, or someone
 * else's, is not found; an operator needs a recorded reason, as on the pages.
 */
export async function requirePersonalDashboard(
  kind: PersonalProfileKind,
  profileId: string,
): Promise<PersonalProfileAccess> {
  const { user } = await requireOnboarded();
  const owned =
    kind === "expert" ? user.expertProfileId : user.learnerProfileId;
  if (owned !== profileId && !isBackofficeRole(user.role)) notFound();
  return requirePersonalProfileAccess(kind, profileId);
}
