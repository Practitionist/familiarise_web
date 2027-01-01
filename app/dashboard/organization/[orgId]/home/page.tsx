import { redirect } from "next/navigation";
import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { getOrgAnalytics, orgAnalyticsForRole } from "@/lib/data/org-analytics";
import { getOrgActivityFeed } from "@/lib/data/org-activity";
import { getOrgMemberOverview } from "@/lib/data/org-overview";
import { resolveViewerZone } from "@/lib/time/viewer-zone";

import { HomePageClient } from "./HomePageClient";

export default async function OrgHomePage({
  params,
}: {
  params: Promise<{ orgId: string }>;
}) {
  const { orgId } = await params;
  const queryClient = new QueryClient();

  const baseAccess = await requireOrgAccess(orgId, {
    readOnly: true,
    allowSuspended: true,
  });
  if (baseAccess.error) {
    redirect("/dashboard");
  }

  const { member, org, session } = baseAccess;
  const active = member.status === "ACTIVE";

  // The operator Overview reads the analytics aggregate and activity feed, so
  // only the roles holding `activity.read` get them seeded.
  const operator = active && hasOrgPermission(member, "activity.read");
  if (operator) {
    await Promise.allSettled([
      queryClient.prefetchQuery({
        queryKey: ["org-analytics", orgId],
        queryFn: async () => {
          const analytics = await getOrgAnalytics(orgId);
          return analytics && orgAnalyticsForRole(analytics, member.role);
        },
      }),
      queryClient.prefetchQuery({
        queryKey: ["org-activity", orgId],
        queryFn: () =>
          getOrgActivityFeed(
            orgId,
            member.role,
            resolveViewerZone({ userTimezone: session.user.timezone }),
            4,
          ).then((rows) => ({
            activity: rows,
          })),
      }),
    ]);
  }

  // Members (the roles without an operations or finance Overview) see their own.
  const own =
    active && member.role === "MEMBER"
      ? await getOrgMemberOverview({
          orgId,
          userId: session.user.id,
          orgMembershipId: member.id,
          expertProfileId: member.expertProfileId,
          rateCardOverrideId: member.rateCardOverrideId,
          isLearner: member.persona === "LEARNER" && org.canSponsor,
          isExpert: member.persona === "EXPERT" && org.canHost,
        })
      : null;

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <HomePageClient orgId={orgId} viewerId={session.user.id} member={own} />
    </HydrationBoundary>
  );
}
