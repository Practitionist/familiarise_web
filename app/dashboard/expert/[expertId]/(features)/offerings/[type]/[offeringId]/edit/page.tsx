"use client";

import { notFound, useParams, useSearchParams } from "next/navigation";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PlannerSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { OfferingEditorContainer } from "@/components/offerings/editor/OfferingEditorContainer";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";
import { Button } from "@/components/ui/button";
import {
  productEditorMustThrow,
  useDigitalProduct,
  useOfferingEvent,
} from "@/components/offerings/editor/load-offering";
import { OFFERING_MANIFESTS } from "@/components/offerings/editor/manifests";
import type {
  EditorOfferingType,
  OfferingType,
} from "@/components/offerings/editor/manifest";

function EditorSkeleton() {
  return (
    <>
      <DashboardHeader title="Edit offering" />
      <DashboardContent>
        <PlannerSkeleton />
      </DashboardContent>
    </>
  );
}

export default function EditOfferingPage() {
  const params = useParams();
  const expertId = params.expertId as string;
  const type = params.type as EditorOfferingType;
  const offeringId = params.offeringId as string;

  if (type === "digital-product") {
    return <EditDigitalProduct expertId={expertId} productId={offeringId} />;
  }
  if (!OFFERING_MANIFESTS[type]) notFound();
  return (
    <EditPlanOffering expertId={expertId} type={type} offeringId={offeringId} />
  );
}

function EditDigitalProduct({
  expertId,
  productId,
}: Readonly<{ expertId: string; productId: string }>) {
  const product = useDigitalProduct(productId);
  if (product.isLoading) return <EditorSkeleton />;
  if (productEditorMustThrow(product)) throw product.error;
  if (!product.data) notFound();
  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      {product.isRefetchError && (
        <p
          role="alert"
          className="mb-3 flex flex-wrap items-center gap-2 text-sm text-amber-700"
        >
          Couldn&apos;t refresh this product; showing the last loaded version.
          <Button
            size="sm"
            variant="outline"
            disabled={product.isFetching}
            onClick={() => void product.refetch()}
          >
            Retry
          </Button>
        </p>
      )}
      <DashboardErrorBoundary>
        <DigitalProductEditorContainer
          home={{ kind: "expert", expertId }}
          product={product.data}
        />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}

function EditPlanOffering({
  expertId,
  type,
  offeringId,
}: Readonly<{ expertId: string; type: OfferingType; offeringId: string }>) {
  // A group card names its batch, so the save lands on that Class/Webinar row.
  const instanceId = useSearchParams().get("instance");

  const offering = useOfferingEvent(type, offeringId, instanceId);

  if (offering.isLoading) return <EditorSkeleton />;

  // Query failures are real errors (network / 500), not missing rows — let the
  // dashboard error boundary render them instead of pretending the plan is gone.
  if (offering.isError) throw offering.error;

  if (!offering.data) notFound();

  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      <DashboardErrorBoundary>
        <OfferingEditorContainer
          type={type}
          expertId={expertId}
          initialEvent={offering.data}
        />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
