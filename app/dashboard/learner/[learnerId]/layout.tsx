import { OperatorViewWindow } from "@/components/dashboard/OperatorViewWindow";
import { requirePersonalDashboard } from "@/lib/dashboard/profile-access";
import LearnerDashboardLayout from "./LearnerDashboardLayout";
import { ViewerZone } from "@/app/support/_components/ViewerZone";

/** The guard runs here, above this segment's loading.tsx, so its 404 or redirect is a real status. */
export default async function LearnerLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ learnerId: string }>;
}>) {
  const { learnerId } = await params;
  const { viewEndsAt } = await requirePersonalDashboard("learner", learnerId);
  return (
    <ViewerZone>
      {viewEndsAt && <OperatorViewWindow endsAt={viewEndsAt.toISOString()} />}
      <LearnerDashboardLayout params={params}>
        {children}
      </LearnerDashboardLayout>
    </ViewerZone>
  );
}
