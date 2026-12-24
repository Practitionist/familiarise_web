import { notFound } from "next/navigation";

import { requireOnboarded } from "@/lib/auth-guard";
import { viewerMayOpenProfile } from "@/lib/dashboard/profile-access";
import LearnerDashboardLayout from "./LearnerDashboardLayout";
import { ViewerZone } from "@/app/support/_components/ViewerZone";

/** A missing or not-owned profile id 404s here, above this segment's loading.tsx, so the status is real. */
export default async function LearnerLayout({
  children,
  params,
}: Readonly<{
  children: React.ReactNode;
  params: Promise<{ learnerId: string }>;
}>) {
  const { learnerId } = await params;
  const { user } = await requireOnboarded();
  if (!(await viewerMayOpenProfile("learner", learnerId, user))) notFound();
  return (
    <ViewerZone>
      <LearnerDashboardLayout params={params}>
        {children}
      </LearnerDashboardLayout>
    </ViewerZone>
  );
}
