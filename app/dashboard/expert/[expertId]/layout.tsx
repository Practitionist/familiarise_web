import { OperatorViewWindow } from "@/components/dashboard/OperatorViewWindow";
import { requirePersonalDashboard } from "@/lib/dashboard/profile-access";
import ExpertDashboardLayout from "./ExpertDashboardLayout";
import { ViewerZone } from "@/app/support/_components/ViewerZone";

/** The guard runs here, above this segment's loading.tsx, so its 404 or redirect is a real status. */
export default async function ExpertLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ expertId: string }>;
}>) {
  const { expertId } = await params;
  const { viewEndsAt } = await requirePersonalDashboard("expert", expertId);
  return (
    <ViewerZone>
      {viewEndsAt && <OperatorViewWindow endsAt={viewEndsAt.toISOString()} />}
      <ExpertDashboardLayout params={params}>{children}</ExpertDashboardLayout>
    </ViewerZone>
  );
}
