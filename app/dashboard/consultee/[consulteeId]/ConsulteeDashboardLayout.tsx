"use client";

import { use, useMemo } from "react";
import type { User } from "@prisma/client";

import { BreadcrumbOverrideProvider } from "@/components/dashboard/breadcrumb-override";
import {
  PersonalDashboardLayoutCore,
  type PersonalDashboardUser,
} from "@/components/dashboard/PersonalDashboardLayoutCore";
import {
  buildConsulteeNav,
  CONSULTEE_PAGE_LABELS,
} from "@/lib/dashboard/nav/consultee";
import { usePersonalNavBadges } from "@/hooks/usePersonalNavBadges";
import { fetchConsulteeDetails } from "@/lib/user";
import { viewedPerson } from "@/lib/dashboard/operator-view";
import type { TConsulteeProfile } from "@/types/consultee";
import type { UserProfileIds } from "@/types/user";
import { PERSONAL_SIDE_LABEL } from "@/lib/labels/personal-dashboard";
import { UserProvider } from "./UserContext";
import { consulteeSettingsGroups } from "./(features)/settings/settings";

const PREFETCH_SUFFIXES = ["home"];

// Module-level so it is not a nested component definition: the shell must
// not remount the provider subtree on every layout render.
// Boundary cast: the core's structural user carries the GET /api/user/[id]
// payload at runtime, the Prisma User plus its five profile ids.
function wrapConsulteeShell(
  shell: React.ReactNode,
  user: PersonalDashboardUser,
  profile: TConsulteeProfile | null | undefined,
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
  params: Promise<{ consulteeId: string }>;
}

export default function ConsulteeDashboardLayout(props: Readonly<PageProps>) {
  return (
    <BreadcrumbOverrideProvider>
      <ConsulteeLayoutInner {...props} />
    </BreadcrumbOverrideProvider>
  );
}

function ConsulteeLayoutInner({ children, params }: Readonly<PageProps>) {
  const { consulteeId } = use(params);
  const nav = useMemo(() => buildConsulteeNav(consulteeId), [consulteeId]);
  const settingsGroups = useMemo(
    () => consulteeSettingsGroups(consulteeId),
    [consulteeId],
  );
  const badges = usePersonalNavBadges({});

  return (
    <PersonalDashboardLayoutCore
      routeParam={consulteeId}
      nav={nav}
      settingsGroups={settingsGroups}
      badges={badges}
      chipRole={PERSONAL_SIDE_LABEL.consultee}
      identityFallbackName={PERSONAL_SIDE_LABEL.consultee}
      pageLabels={CONSULTEE_PAGE_LABELS}
      profileQueryKey={["consultee-profile", consulteeId]}
      fetchProfile={() => fetchConsulteeDetails(consulteeId)}
      profileGatesOnUser={false}
      profileDisplayName={(profile) => profile?.user?.name}
      profileDisplayImage={(profile) => profile?.user?.image}
      profileOwnerName={(profile) => profile?.user?.name}
      hasAccess={(user) =>
        !!user &&
        (user.role === "ADMIN" ||
          user.role === "STAFF" ||
          user.learnerProfileId === consulteeId)
      }
      resolveRedirectTarget={(user) =>
        user.learnerProfileId && user.learnerProfileId !== consulteeId
          ? `/dashboard/consultee/${user.learnerProfileId}/home`
          : "/dashboard"
      }
      prefetchSuffixes={PREFETCH_SUFFIXES}
      requireUserDetails
      includeUserError
      wrapShell={wrapConsulteeShell}
    >
      {children}
    </PersonalDashboardLayoutCore>
  );
}
