"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { TdsTab } from "@/components/dashboard/backoffice/tds/TdsTab";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import {
  INVOICE_TAX_TAB_LABEL,
  invoiceTaxTabs,
  type InvoiceTaxTab,
} from "@/lib/backoffice/invoice-tax-tabs";
import { replaceUrl } from "@/lib/navigation/history";

import { ConsumerInvoicesTab } from "./ConsumerInvoicesTab";
import { GstRegisterDownload } from "./GstRegisterDownload";
import { OrgInvoicesTab } from "./OrgInvoicesTab";

const TAB_KEYS = ["tab"] as const;
const DEFAULT_TAB: InvoiceTaxTab = "b2c";

function TabBody({ tab }: Readonly<{ tab: InvoiceTaxTab }>) {
  switch (tab) {
    case "b2c":
      return <ConsumerInvoicesTab />;
    case "b2b":
      return <OrgInvoicesTab />;
    case "gst-register":
      return <GstRegisterDownload />;
    case "tds":
      return <TdsTab />;
  }
}

/**
 * Invoices & tax: invoices to learners and to organisations, the monthly GST
 * register and TDS, one tab each in the URL (`?tab=`).
 */
export function InvoicesTaxPage({
  tdsEnabled,
}: Readonly<{
  /** ENABLE_TDS_ADMIN_VIEW, read by the server page. */
  tdsEnabled: boolean;
}>) {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tabs = invoiceTaxTabs(can, { tdsEnabled });
  // A tab the viewer is not shown opens the first tab.
  const tab = tabs.find((key) => key === filters.tab) ?? DEFAULT_TAB;

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(value === DEFAULT_TAB ? pathname : `${pathname}?tab=${value}`);

  return (
    <div className="space-y-6">
      <PageHeader title="Invoices and tax" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          {tabs.map((key) => (
            <TabsTrigger key={key} value={key}>
              {INVOICE_TAX_TAB_LABEL[key]}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value={tab} className="space-y-4">
          <TabBody tab={tab} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
