import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { timePageReads } from "@/lib/observability/page-timing";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { getMentorshipPlanDetail } from "@/lib/data/plan-details";

// Runs above this segment's loading.tsx, so a missing, archived or ORG_ONLY-for-outsiders plan answers 404 before any
// Suspense fallback commits a 200.
export default async function MentorshipPlanLayout({
  children,
  params,
}: Readonly<{
  children: ReactNode;
  params: Promise<{ mentorshipPlanId: string }>;
}>) {
  const { mentorshipPlanId } = await params;
  const plan = await timePageReads(() =>
    getMentorshipPlanDetail(mentorshipPlanId),
  );
  if (!plan || !(await timePageReads(() => canViewPlanDetail(plan))))
    notFound();

  return children;
}
