"use client";

import { use } from "react";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import LearningProfileForm from "./LearningProfileForm";

/** Settings › Learning profile — the learner fields that used to be all of Settings. */
export default function LearningProfilePage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string }> }>) {
  const { learnerId } = use(params);
  return (
    <DashboardErrorBoundary>
      <LearningProfileForm learnerId={learnerId} />
    </DashboardErrorBoundary>
  );
}
