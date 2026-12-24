"use client";

import { useParams } from "next/navigation";
import { DashboardRouteError } from "@/components/dashboard/DashboardRouteError";

export default function ExpertDashboardError({
  error,
  reset,
}: Readonly<{
  error: Error & { digest?: string };
  reset: () => void;
}>) {
  const params = useParams<{ expertId: string }>();

  return (
    <DashboardRouteError
      error={error}
      reset={reset}
      scope="dashboard/consultant"
      event="consultant_dashboard_error"
      entityKey="expertId"
      entityId={params?.expertId ?? "unknown"}
      title="Something went wrong in your dashboard"
      devFallbackMessage="An unexpected error occurred while loading the expert dashboard."
      escape={{ href: "/dashboard", label: "Back to dashboard" }}
    />
  );
}
