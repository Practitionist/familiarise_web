"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import type { OrgMemberOverview } from "@/lib/data/org-overview";
import type { OrgViewer } from "@/lib/enterprise/org-activation";

import { FinanceOverview } from "./FinanceOverview";
import { MemberOverview, type MemberKind } from "./MemberOverview";
import { OperatorOverview } from "./OperatorOverview";
import { OverviewLoading, OverviewPage } from "./OverviewParts";
import { SupportOverview } from "./SupportOverview";

/**
 * The organisation Overview, shaped by role: operators get what needs them and
 * the programs, finance the money, support the queue, and members their own
 * sessions. A suspended member keeps only the sessions already booked.
 */
export function HomePageClient({
  orgId,
  viewerId,
  member,
}: Readonly<{
  orgId: string;
  viewerId: string;
  /** Read on the server for a member's own Overview; null for other roles. */
  member: OrgMemberOverview | null;
}>) {
  const { data: org } = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  });

  // No role is known yet, so no variant is painted.
  if (!org) {
    return (
      <OverviewPage description="">
        <OverviewLoading />
      </OverviewPage>
    );
  }

  const { membership, organization } = org;
  if (membership.status === "SUSPENDED") {
    return (
      <OverviewPage description="Your membership is paused.">
        <Panel>
          <EmptyState
            className="px-5"
            title="Your booked sessions still happen"
            description="You can see and join them in Appointments, and open their files in Library. New bookings wait until an owner restores your membership."
            action={
              <Button asChild variant="outline" className="min-h-10">
                <Link href={`/dashboard/organization/${orgId}/appointments`}>
                  Open my appointments
                </Link>
              </Button>
            }
          />
        </Panel>
      </OverviewPage>
    );
  }

  const viewer: OrgViewer = {
    role: membership.role,
    persona: membership.persona,
    canSponsor: organization.canSponsor,
    canHost: organization.canHost,
    expertProfileId: membership.expertProfileId ?? null,
  };
  const shared = { orgId, orgName: organization.name, viewer };

  if (hasOrgPermission(viewer, "activity.read")) {
    return <OperatorOverview {...shared} />;
  }
  if (membership.role === "BILLING_ADMIN") {
    return <FinanceOverview {...shared} status={organization.status} />;
  }
  if (membership.role === "SUPPORT") return <SupportOverview {...shared} />;

  if (!member) {
    return (
      <OverviewPage description="">
        <OverviewLoading />
      </OverviewPage>
    );
  }
  let kind: MemberKind = "member";
  if (membership.persona === "LEARNER" && organization.canSponsor) {
    kind = "learner";
  } else if (membership.persona === "EXPERT" && organization.canHost) {
    kind = "expert";
  }
  return (
    <MemberOverview {...shared} viewerId={viewerId} kind={kind} data={member} />
  );
}
