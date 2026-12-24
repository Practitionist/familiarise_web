import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

import { ReviewsInbox } from "./ReviewsInbox";

type PageProps = {
  params: Promise<{ expertId: string }>;
};

/**
 * /dashboard/consultant/[expertId]/reviews — what learners say, and the
 * right of reply (#1527 Q5, #1300). The read is session-derived and
 * owner-only; the guard here keeps the route itself to its owner.
 */
export default async function ReviewsPage({ params }: Readonly<PageProps>) {
  const { expertId } = await params;
  await requirePersonalProfileAccess("expert", expertId);
  return (
    <>
      <DashboardHeader
        title="Reviews"
        description="What learners say about your sessions, and your replies"
      />
      <ReviewsInbox expertId={expertId} />
    </>
  );
}
