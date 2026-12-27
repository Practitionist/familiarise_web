"use client";

import { notFound, useParams, useSearchParams } from "next/navigation";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PlannerSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { OfferingEditorContainer } from "@/components/offerings/editor/OfferingEditorContainer";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";
import { useOfferingEvent } from "@/components/offerings/editor/load-offering";
import { OFFERING_MANIFESTS } from "@/components/offerings/editor/manifests";
import type {
  EditorOfferingType,
  OfferingType,
} from "@/components/offerings/editor/manifest";

/**
 * Authoring an offering is a page, not a dialog. `?from=<planId>` is the
 * Offerings card's Duplicate (#1527 §7.2): the editor opens prefilled with a
 * copy of that plan, and nothing is saved until the owner saves it.
 */
export default function NewOfferingPage() {
  const params = useParams();
  const expertId = params.expertId as string;
  const type = params.type as EditorOfferingType;

  if (type === "digital-product") {
    return (
      <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
        <DashboardErrorBoundary>
          <DigitalProductEditorContainer home={{ kind: "expert", expertId }} />
        </DashboardErrorBoundary>
      </DashboardContent>
    );
  }
  if (!OFFERING_MANIFESTS[type]) notFound();
  return <NewPlanOffering expertId={expertId} type={type} />;
}

function NewPlanOffering({
  expertId,
  type,
}: Readonly<{ expertId: string; type: OfferingType }>) {
  const fromId = useSearchParams().get("from");

  const source = useOfferingEvent(type, fromId);

  if (fromId && source.isLoading) {
    return (
      <DashboardContent>
        <PlannerSkeleton />
      </DashboardContent>
    );
  }
  if (source.isError) throw source.error;

  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      <DashboardErrorBoundary>
        <OfferingEditorContainer
          type={type}
          expertId={expertId}
          duplicateOf={source.data ?? undefined}
        />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
