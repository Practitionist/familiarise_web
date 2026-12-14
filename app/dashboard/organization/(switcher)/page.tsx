/**
 * /dashboard/organization is no longer a standalone "your orgs" list; the
 * portfolio lives at /dashboard/org-workspace/<id>/home. This page only
 * keeps old bookmarks and bell payloads working.
 *
 * Every case resolves in one redirect, so no two-hop loop through /dashboard:
 *   - workspace profile → the portfolio home
 *   - ORG_OPERATOR without one → the create wizard
 *   - anyone else → /dashboard, which routes by role
 */

import { redirect } from "next/navigation";
import { getSession } from "@/lib/auth-server";

export default async function OrganizationSwitcherRedirect() {
  const session = await getSession();
  if (!session?.user?.id) redirect("/auth/signin");

  if (session.user.orgWorkspaceProfileId) {
    redirect(
      `/dashboard/org-workspace/${session.user.orgWorkspaceProfileId}/home`,
    );
  }
  if (session.user.role === "ORG_OPERATOR") {
    redirect("/dashboard/organization/create");
  }
  redirect("/dashboard");
}
