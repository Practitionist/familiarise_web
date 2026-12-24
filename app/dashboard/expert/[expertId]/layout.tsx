import { notFound } from "next/navigation";

import { requireOnboarded } from "@/lib/auth-guard";
import { viewerMayOpenProfile } from "@/lib/dashboard/profile-access";
import ExpertDashboardLayout from "./ExpertDashboardLayout";
import { ViewerZone } from "@/app/support/_components/ViewerZone";

/** A missing or not-owned profile id 404s here, above this segment's loading.tsx, so the status is real. */
export default async function ExpertLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ expertId: string }>;
}>) {
  const { expertId } = await params;
  const { user } = await requireOnboarded();
  if (!(await viewerMayOpenProfile("expert", expertId, user))) notFound();
  return (
    <ViewerZone>
      <ExpertDashboardLayout params={params}>{children}</ExpertDashboardLayout>
    </ViewerZone>
  );
}
