"use client";

import { notFound } from "next/navigation";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { PlannerSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { DigitalProductEditorContainer } from "@/components/offerings/editor/DigitalProductEditorContainer";
import { useDigitalProduct } from "@/components/offerings/editor/load-offering";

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
  if (product.isError) throw product.error;
  if (!product.data) notFound();
  return (
    <DashboardContent className="content-flush-bottom flex flex-1 flex-col">
      <DashboardErrorBoundary>
        <DigitalProductEditorContainer
          home={{ kind: "organization", orgId }}
          product={product.data}
        />
      </DashboardErrorBoundary>
    </DashboardContent>
  );
}
