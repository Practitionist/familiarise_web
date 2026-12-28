"use client";

/**
 * Members: the roster, or names only without `members.read`, and the
 * invitations for `invitations.manage`.
 */
import Link from "next/link";
import { useSearchParams } from "next/navigation";

import { LinkTabs } from "@/components/dashboard/LinkTabs";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { Button } from "@/components/ui/button";

import { LeaveOrganization } from "../LeaveOrganization";
import { useOrgRole } from "../useOrgRole";
import { AddPeopleDialog } from "./AddPeopleDialog";
import { MemberDirectoryPanel } from "./MemberDirectoryPanel";
import { MemberInvitationsPanel } from "./MemberInvitationsPanel";
import { MembersPageClient } from "./MembersPageClient";

export function MembersTabs({ orgId }: Readonly<{ orgId: string }>) {
  const { can, canSponsor, canHost, orgName, isLoading } = useOrgRole(orgId);
  const searchParams = useSearchParams();

  // useOrgRole reads as MEMBER while loading, which would flash the wrong page.
  if (isLoading) return <PanelSkeleton />;

  const base = `/dashboard/organization/${orgId}/members`;
  const invites = can("invitations.manage");
  const tab =
    invites && searchParams.get("tab") === "invitations"
      ? "invitations"
      : "people";
  // Roles whose own pages carry no way out: no program, no pay, no Settings.
  const leavesFromHere =
    !can("myProgram.read") &&
    !can("myArrangement.read") &&
    !can("settings.manage");

  const panel = () => {
    if (tab === "invitations") return <MemberInvitationsPanel orgId={orgId} />;
    if (can("members.read")) return <MembersPageClient orgId={orgId} />;
    return can("members.directory") ? (
      <MemberDirectoryPanel orgId={orgId} />
    ) : null;
  };

  return (
    <>
      <DashboardHeader
        title="Members"
        description={
          can("members.read")
            ? `Everyone at ${orgName} on Familiarise.`
            : `The people at ${orgName}.`
        }
        actions={
          invites && (
            <>
              {canSponsor && (
                <Button asChild variant="outline" className="min-h-10">
                  <Link href={`${base}/import`}>Import a file</Link>
                </Button>
              )}
              <AddPeopleDialog
                orgId={orgId}
                canSponsor={canSponsor}
                canHost={canHost}
              />
            </>
          )
        }
      />
      {invites && (
        <LinkTabs
          current={tab === "people" ? base : `${base}?tab=invitations`}
          tabs={[
            { label: "People", href: base },
            { label: "Invitations", href: `${base}?tab=invitations` },
          ]}
        />
      )}
      <DashboardContent>
        {panel()}
        {leavesFromHere && <LeaveOrganization orgId={orgId} name={orgName} />}
      </DashboardContent>
    </>
  );
}
