"use client";

import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { MentorshipsTab } from "@/components/dashboard/backoffice/payments/MentorshipsTab";
import { PaymentsList } from "@/components/dashboard/backoffice/payments/PaymentsList";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useListParams } from "@/hooks/useListParams";
import { replaceUrl } from "@/lib/navigation/history";

const TAB_KEYS = ["tab"] as const;
const MENTORSHIPS = "mentorships";

/**
 * Payments, and for a viewer who may read them, the mentorships those payments
 * bought as a second tab.
 */
export function PaymentsPage() {
  const pathname = usePathname();
  const { can } = useBackofficeCapability();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const showMentorships = can("subscriptions.read");
  const tab =
    showMentorships && filters.tab === MENTORSHIPS ? MENTORSHIPS : "payments";

  if (!showMentorships) {
    return (
      <div className="space-y-6">
        <PageHeader title="Payments" />
        <PaymentsList />
      </div>
    );
  }

  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onTabChange = (value: string) =>
    replaceUrl(
      value === MENTORSHIPS ? `${pathname}?tab=${MENTORSHIPS}` : pathname,
    );

  return (
    <div className="space-y-6">
      <PageHeader title="Payments" />
      <Tabs value={tab} onValueChange={onTabChange}>
        <TabsList>
          <TabsTrigger value="payments">Payments</TabsTrigger>
          <TabsTrigger value={MENTORSHIPS}>Mentorships</TabsTrigger>
        </TabsList>
        <TabsContent value="payments" className="space-y-4">
          <PaymentsList />
        </TabsContent>
        <TabsContent value={MENTORSHIPS} className="space-y-4">
          <MentorshipsTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
