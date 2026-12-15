"use client";

import { notFound } from "next/navigation";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PlannerSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";
import { Button } from "@/components/ui/button";
import {
  productEditorMustThrow,
  useDigitalProduct,
} from "@/components/offerings/editor/load-offering";

/** Loads the product's owner view (files, sales, status) and opens the shared editor. */
export function OrgProductEditor({
  orgId,
  productId,
}: Readonly<{ orgId: string; productId: string }>) {
  const product = useDigitalProduct(productId);
  if (product.isLoading) {
    return (
      <>
        <DashboardHeader title="Edit product" />
        <DashboardContent>
          <PlannerSkeleton />
        </DashboardContent>
      </>
    );
  }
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
          home={{ kind: "organization", orgId }}
          product={product.data}
        />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
