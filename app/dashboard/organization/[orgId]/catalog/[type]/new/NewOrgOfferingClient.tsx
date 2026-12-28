"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { OfferingEditorContainer } from "@/components/offerings/editor/OfferingEditorContainer";
import type { OfferingType } from "@/components/offerings/editor/manifest";

/**
 * Org authoring uses the same editor and the same create route as personal
 * authoring; `organizationId` makes the organisation the new offering's owner.
 */
export function NewOrgOfferingClient({
  orgId,
  type,
}: Readonly<{ orgId: string; type: OfferingType }>) {
  const search = useSearchParams();
  // Which expert gives it, chosen on the page before this one.
  const expertId = search.get("expertId") ?? "";

  const returnHref = `/dashboard/organization/${orgId}/catalog`;

  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      <DashboardErrorBoundary>
        {expertId ? (
          <OfferingEditorContainer
            type={type}
            expertId={expertId}
            returnHref={returnHref}
            organizationId={orgId}
          />
        ) : (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Choose the expert who gives it first.
            </p>
            <Link href={`${returnHref}/new`} className="text-sm underline">
              Choose an expert
            </Link>
          </div>
        )}
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
