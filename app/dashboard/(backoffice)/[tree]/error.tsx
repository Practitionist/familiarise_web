"use client";

import { useParams } from "next/navigation";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { DashboardRouteError } from "@/components/dashboard/DashboardRouteError";
import {
  backofficeLandingHref,
  isBackofficeTree,
} from "@/lib/backoffice/capability";

/** Where "back" goes: the landing of the tree the failed page sits in. */
function landingOf(tree: string): { href: string; label: string } {
  if (!isBackofficeTree(tree)) {
    return { href: "/dashboard", label: "Back to the back office" };
  }
  return {
    href: backofficeLandingHref({ tree }),
    label: tree === "admin" ? "Back to Home" : "Back to the Support inbox",
  };
}

/** A failed back-office page: a short message, Try again, the error id to copy, and the way back. */
export default function BackofficeDashboardError({
  error,
  reset,
}: Readonly<{
  error: Error & { digest?: string };
  reset: () => void;
}>) {
  const tree = useParams<{ tree: string }>()?.tree ?? "";

  return (
    <DashboardRouteError
      error={error}
      reset={reset}
      scope={`dashboard/${tree}`}
      event="backoffice_dashboard_error"
      entityKey="area"
      entityId={tree}
      title="Something went wrong in the back office"
      devFallbackMessage="An unexpected error occurred while loading the back office."
      escape={landingOf(tree)}
      renderErrorId={(id) => <CopyId value={id} label="Error ID" />}
    />
  );
}
