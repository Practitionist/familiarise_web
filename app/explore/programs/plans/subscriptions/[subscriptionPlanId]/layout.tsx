import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { timePageReads } from "@/lib/observability/page-timing";
import { canViewPlanDetail } from "@/lib/data/plan-viewable";
import { getSubscriptionPlanDetail } from "@/lib/data/plan-details";

// Runs above this segment's loading.tsx, so a missing, archived or ORG_ONLY-for-outsiders plan answers 404 before any
// Suspense fallback commits a 200.
export default async function SubscriptionPlanLayout({
  children,
  params,
}: Readonly<{
  children: ReactNode;
  params: Promise<{ subscriptionPlanId: string }>;
}>) {
  const { subscriptionPlanId } = await params;
  const plan = await timePageReads(() =>
    getSubscriptionPlanDetail(subscriptionPlanId),
  );
  if (!plan || !(await timePageReads(() => canViewPlanDetail(plan))))
    notFound();

  return children;
}
