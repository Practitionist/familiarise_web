"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ProductsTab } from "@/components/dashboard/backoffice/moderation/ProductsTab";
import { ReportsTab } from "@/components/dashboard/backoffice/moderation/ReportsTab";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { useListParams } from "@/hooks/useListParams";

const TAB_KEYS = ["tab"] as const;

/**
 * Reported content: the reports queue and the reported-products queue. Each
 * tab's count is the queue the menu's badge adds up.
 */
export function ModerationPageClient() {
  const { basePath } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const queues = useBackofficeNavCounts({ detail: true }).data?.queues;
  const reports = `${basePath}/moderation`;
  const products = `${reports}?tab=products`;
  const onProducts = filters.tab === "products";

  return (
    <div>
      <PageHeader
        title="Reported content"
        description="Reviews, messages, profiles and products people told us about, longest wait first."
      />
      <LinkTabs
        current={onProducts ? products : reports}
        tabs={[
          {
            label: "Reports",
            href: reports,
            count: queues?.reports?.count,
          },
          {
            label: "Products",
            href: products,
            count: queues?.productReports?.count,
          },
        ]}
      />
      {onProducts ? <ProductsTab /> : <ReportsTab />}
    </div>
  );
}
