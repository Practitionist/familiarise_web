"use client";

/** The title, tabs and main button the Offerings pages share. */
import Link from "next/link";

import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import { OfferingsTabs } from "../PageTabs";
import { useOrgRole } from "../useOrgRole";

export function OfferingsHeader({
  orgId,
  current,
  canAdd,
  sellsProducts,
}: Readonly<{
  orgId: string;
  current: "offers" | "files" | "cohosts";
  /** There is an expert to give it, or it can be a product. */
  canAdd: boolean;
  sellsProducts: boolean;
}>) {
  const { orgName, orgActive } = useOrgRole(orgId);
  return (
    <>
      <DashboardHeader
        title="Offerings"
        description={`${sellsProducts ? "Webinars, classes and products" : "Webinars and classes"} ${orgName} sells.`}
        actions={
          canAdd &&
          orgActive && (
            <Button asChild className="min-h-10">
              <Link href={`/dashboard/organization/${orgId}/catalog/new`}>
                Add an offering
              </Link>
            </Button>
          )
        }
      />
      <OfferingsTabs orgId={orgId} current={current} />
    </>
  );
}
