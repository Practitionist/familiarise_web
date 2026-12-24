import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readOwnReviews } from "@/lib/own-reviews";
import prisma from "@/lib/prisma";
import { OwnReviewsList } from "./OwnReviewsList";

/** My reviews: every review this learner wrote, its state, the expert's reply, and edit and delete. */
export default async function LearnerReviewsPage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = await params;
  // Redirects anyone who neither owns this profile nor inspects it as staff.
  const access = await requirePersonalProfileAccess("learner", learnerId);
  const reviews = await readOwnReviews(prisma, learnerId);
  return (
    <DashboardContent>
      <PageHeader
        title="My reviews"
        description="The reviews you wrote, as experts and visitors see them."
      />
      <OwnReviewsList
        reviews={reviews}
        appointmentsHref={`/dashboard/consultee/${learnerId}/appointments`}
        canChange={!access.isInspecting}
      />
    </DashboardContent>
  );
}
