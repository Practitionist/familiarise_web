"use client";

import { use, useMemo } from "react";
import type { User } from "@prisma/client";

import { BreadcrumbOverrideProvider } from "@/components/dashboard/breadcrumb-override";
import {
  PersonalDashboardLayoutCore,
  type PersonalDashboardUser,
} from "@/components/dashboard/PersonalDashboardLayoutCore";
import {
  buildLearnerNav,
  LEARNER_PAGE_LABELS,
} from "@/lib/dashboard/nav/learner";
import { usePersonalNavBadges } from "@/hooks/usePersonalNavBadges";
import { fetchLearnerDetails } from "@/lib/user";
import { viewedPerson } from "@/lib/dashboard/operator-view";
import type { TLearnerProfile } from "@/types/learner";
import type { UserProfileIds } from "@/types/user";
import { PERSONAL_SIDE_LABEL } from "@/lib/labels/personal-dashboard";
import { UserProvider } from "./UserContext";
import { learnerSettingsGroups } from "./(features)/settings/settings";

const PREFETCH_SUFFIXES = ["home"];

// Module-level so it is not a nested component definition: the shell must
// not remount the provider subtree on every layout render.
// Boundary cast: the core's structural user carries the GET /api/user/[id]
// payload at runtime, the Prisma User plus its five profile ids.
function wrapLearnerShell(
  shell: React.ReactNode,
  user: PersonalDashboardUser,
  profile: TLearnerProfile | null | undefined,
) {
  return (
    <UserProvider
      userDetails={user as User & UserProfileIds}
      learner={viewedPerson(profile)}
    >
      {shell}
    </UserProvider>
  );
}

interface PageProps {
  children: React.ReactNode;
  params: Promise<{ learnerId: string }>;
}

export default function LearnerDashboardLayout(props: Readonly<PageProps>) {
  return (
    <BreadcrumbOverrideProvider>
      <LearnerLayoutInner {...props} />
    </BreadcrumbOverrideProvider>
  );
}

function LearnerLayoutInner({ children, params }: Readonly<PageProps>) {
  const { learnerId } = use(params);
  const nav = useMemo(() => buildLearnerNav(learnerId), [learnerId]);
  const settingsGroups = useMemo(
    () => learnerSettingsGroups(learnerId),
    [learnerId],
  );
  const badges = usePersonalNavBadges({});

  return (
    <PersonalDashboardLayoutCore
      routeParam={learnerId}
      nav={nav}
      settingsGroups={settingsGroups}
      badges={badges}
      chipRole={PERSONAL_SIDE_LABEL.learner}
      identityFallbackName={PERSONAL_SIDE_LABEL.learner}
      pageLabels={LEARNER_PAGE_LABELS}
      profileQueryKey={["consultee-profile", learnerId]}
      fetchProfile={() => fetchLearnerDetails(learnerId)}
      profileGatesOnUser={false}
      profileDisplayName={(profile) => profile?.user?.name}
      profileDisplayImage={(profile) => profile?.user?.image}
      profileOwnerName={(profile) => profile?.user?.name}
      hasAccess={(user) =>
        !!user &&
        (user.role === "ADMIN" ||
          user.role === "STAFF" ||
          user.learnerProfileId === learnerId)
      }
      resolveRedirectTarget={(user) =>
        user.learnerProfileId && user.learnerProfileId !== learnerId
          ? `/dashboard/consultee/${user.learnerProfileId}/home`
          : "/dashboard"
      }
      prefetchSuffixes={PREFETCH_SUFFIXES}
      requireUserDetails
      includeUserError
      wrapShell={wrapLearnerShell}
    >
      {children}
    </PersonalDashboardLayoutCore>
  );
}
