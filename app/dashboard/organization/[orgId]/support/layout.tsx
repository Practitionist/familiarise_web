import { notFound } from "next/navigation";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { HelpSupportLayout } from "@/components/dashboard/shared/support/HelpSupportLayout";

export default async function HelpLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ orgId: string }>;
}>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    allowSuspended: true,
  });
  if (access.error) notFound();
  const active = access.member.status === "ACTIVE";
  // Platform staff answer cases, so they don't open them.
  const canAsk =
    active &&
    hasOrgPermission(access.member, "supportRequests.org") &&
    access.session.user.role !== "ADMIN" &&
    access.session.user.role !== "STAFF";
  return (
    <HelpSupportLayout
      basePath={`/dashboard/organization/${orgId}`}
      organization
      canTriage={active && hasOrgPermission(access.member, "operations.read")}
      ask={
        canAsk
          ? {
              organizationId: orgId,
              ownershipScope: hasOrgPermission(
                access.member,
                "supportCases.operations.manage",
              )
                ? "ORG_OPERATIONS"
                : "ORG_BILLING",
            }
          : undefined
      }
    >
      {children}
    </HelpSupportLayout>
  );
}
