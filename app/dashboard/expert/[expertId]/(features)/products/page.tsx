import Link from "next/link";
import { Plus } from "lucide-react";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { DigitalProductList } from "@/components/offerings/list/DigitalProductList";
import { Button } from "@/components/ui/button";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

/** The list is read from the session, so only the expert whose page this is gets one. */
export default async function ProductsPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  return (
    <>
      <DashboardHeader
        title="My products"
        description="Files you sell once, for buyers to keep."
        actions={
          access.isInspecting ? undefined : (
            <Button asChild className="min-h-10">
              <Link
                href={`/dashboard/expert/${expertId}/offerings/digital-product/new`}
              >
                <Plus className="h-4 w-4" aria-hidden />
                New product
              </Link>
            </Button>
          )
        }
      />
      <DashboardContent>
        {access.isInspecting ? (
          <p className="text-sm text-muted-foreground">
            Only the expert can see their products here. Staff review listings
            under Moderation.
          </p>
        ) : (
          <DigitalProductList expertId={expertId} />
        )}
      </DashboardContent>
    </>
  );
}
