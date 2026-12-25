import { notFound } from "next/navigation";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { ProductOverview } from "@/components/dashboard/products/ProductOverview";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readOwnerProduct } from "@/lib/data/expert-products";

/** One product, for the expert who owns it; its numbers are read for nobody else. */
export default async function ProductPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string; productId: string }> }>) {
  const { expertId, productId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  if (access.isInspecting) {
    return (
      <>
        <DashboardHeader title="Product" />
        <DashboardContent>
          <p className="text-sm text-muted-foreground">
            Only the expert can see this page. Staff review listings under
            Moderation.
          </p>
        </DashboardContent>
      </>
    );
  }
  const product = await readOwnerProduct(productId, expertId);
  if (!product) notFound();
  return <ProductOverview expertId={expertId} product={product} />;
}
