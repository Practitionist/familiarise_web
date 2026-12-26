"use client";

import { usePathname } from "next/navigation";

import { ProductsTab } from "@/components/dashboard/backoffice/moderation/ProductsTab";
import { ReportsTab } from "@/components/dashboard/backoffice/moderation/ReportsTab";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;

const withCount = (label: string, count: number | undefined) =>
  count === undefined ? label : `${label} (${count})`;

/**
 * Moderation: the reports queue and the reported-products queue. Each tab's
 * count is the queue the Moderation badge adds up, read from the same counts.
 */
export function ModerationPageClient() {
  const pathname = usePathname();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tab = filters.tab === "products" ? "products" : "reports";
  const queues = useBackofficeNavCounts({ detail: true }).data?.queues;

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === "products" ? `${pathname}?tab=products` : pathname);

  return (
    <div className="space-y-6">
      <PageHeader title="Reported content" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          <TabsTrigger value="reports">
            {withCount("Reports", queues?.reports?.count)}
          </TabsTrigger>
          <TabsTrigger value="products">
            {withCount("Products", queues?.productReports?.count)}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="reports" className="space-y-4">
          <ReportsTab />
        </TabsContent>
        <TabsContent value="products" className="space-y-4">
          <ProductsTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
