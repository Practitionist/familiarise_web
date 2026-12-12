import { redirect } from "next/navigation";

import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { resolvePersonalDashboardHref } from "@/lib/labels/personal-dashboard";

/**
 * Bare /[orgId] route.
 *
 * Routing by role and org capability (ORG-19, #1527):
 *   - MANAGER+      → /home (operator overview)
 *   - LEARNER       → /my-program in a sponsoring org, else /appointments
 *   - EXPERT        → /compensation in a hosting org, else /appointments
 *   - SUPPORT       → /home (read-only operator views; rank-30 passes
 *                    role checks on the lighter pages)
 *   - no membership → personal dashboard fallback (resolver may return
 *                     null if no profile yet — final default is
 *                     /dashboard which routes by role on the client)
 *
 * Platform ADMINs are role-stubbed as OWNER by `requireOrgAccess`
 * elsewhere; they always pass through to /home.
 */
export default async function OrgRoot({
  params,
}: {
  params: Promise<{ orgId: string }>;
}) {
  const { orgId } = await params;
  const session = await getSession();
  if (!session?.user?.id) redirect("/auth/signin");

  if (session.user.role !== "ADMIN") {
    const member = await prisma.orgMembership.findUnique({
      where: {
        userId_organizationId: {
          userId: session.user.id,
          organizationId: orgId,
        },
      },
      select: {
        role: true,
        persona: true,
        status: true,
        organization: { select: { canSponsor: true, canHost: true } },
      },
    });

    if (
      !member ||
      (member.status !== "ACTIVE" && member.status !== "SUSPENDED")
    ) {
      // No active or suspended membership — bounce out to the user's personal dashboard.
      redirect(resolvePersonalDashboardHref(session.user) ?? "/dashboard");
    }

    const base = `/dashboard/organization/${orgId}`;
    if (member.status === "SUSPENDED") {
      redirect(`${base}/appointments`);
    }
    // Those pages need the capability; without it they'd bounce to home.
    // A MEMBER lands on its persona's page; a manager with a persona on home.
    if (member.role === "MEMBER" && member.persona === "LEARNER") {
      redirect(
        member.organization.canSponsor
          ? `${base}/my-program`
          : `${base}/appointments`,
      );
    }
    if (member.role === "MEMBER" && member.persona === "EXPERT") {
      redirect(
        member.organization.canHost
          ? `${base}/compensation`
          : `${base}/appointments`,
      );
    }
    // Every management rung falls through to /home
  }

  redirect(`/dashboard/organization/${orgId}/home`);
}
