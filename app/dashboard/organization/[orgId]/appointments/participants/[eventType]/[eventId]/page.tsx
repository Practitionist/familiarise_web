import { notFound } from "next/navigation";

import { EventRoster } from "@/components/events/EventRoster";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  hasAnyOrgPermission,
  hasOrgPermission,
} from "@/lib/auth/org-permissions";
import {
  hostsGroupEvent,
  ROSTER_READ_GRANTS,
  ROSTER_REMOVE_GRANTS,
} from "@/lib/enterprise/host-roster";
import { rosterKindOf } from "@/lib/events/roster-kind";
import prisma from "@/lib/prisma";

interface PageProps {
  params: Promise<{ orgId: string; eventType: string; eventId: string }>;
}

/**
 * Who joined a webinar or class this organisation hosts. An organisation that only pays for
 * seats, and a member whose role may not read it, get the page of a missing event.
 */
export default async function OrgEventRosterPage({
  params,
}: Readonly<PageProps>) {
  const { orgId, eventType, eventId } = await params;
  const kind = rosterKindOf(eventType);
  if (!kind) notFound();
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    permission: ROSTER_READ_GRANTS,
  });
  if (access.error || !(await hostsGroupEvent(prisma, orgId, kind, eventId))) {
    notFound();
  }
  const base = `/dashboard/organization/${orgId}`;
  return (
    <EventRoster
      kind={kind}
      eventId={eventId}
      back={
        hasOrgPermission(access.member, "catalog.manage")
          ? { href: `${base}/catalog`, label: "Offerings" }
          : {
              href: `${base}/appointments?tab=everyone`,
              label: "Appointments",
            }
      }
      organisation={{
        viewerUserId: access.session.user.id,
        // A platform admin only reads an organisation's pages.
        canRemove:
          access.session.user.role !== "ADMIN" &&
          hasAnyOrgPermission(access.member, ROSTER_REMOVE_GRANTS),
      }}
    />
  );
}
