"use client";

import { useQuery } from "@tanstack/react-query";
import { usePathname } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import {
  SectionTabs,
  type SectionTab,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { useListParams } from "@/hooks/useListParams";
import {
  orgPayoutListPageSchema,
  readListBody,
} from "@/lib/backoffice/money-list-schemas";
import { replaceUrl } from "@/lib/navigation/history";

import { BankAccountsTab, useNameChecks } from "./BankAccountsTab";
import { EarningsTab } from "./EarningsTab";
import { ORG_PAYOUTS_ENDPOINT, OrgPayoutsTab } from "./OrgPayoutsTab";
import { PayoutLimitsTab } from "./PayoutLimitsTab";
import { PayoutsList } from "./PayoutsList";

const TAB_KEYS = ["tab"] as const;

const PAYOUT_PAGE_TABS = [
  "payouts",
  "organisations",
  "accounts",
  "earnings",
  "limits",
] as const;
type PayoutPageTab = (typeof PAYOUT_PAGE_TABS)[number];

const TAB: Record<PayoutPageTab, { label: string; about: string }> = {
  payouts: {
    label: "To experts",
    about: "Money we send to experts, most urgent first.",
  },
  organisations: {
    label: "To organisations",
    about: "Money we send to organisations that host experts.",
  },
  accounts: {
    label: "Bank accounts",
    about: "Accounts we don’t pay into until a person decides.",
  },
  earnings: {
    label: "Held pay",
    about: "Experts’ pay, session by session, and what is holding it back.",
  },
  limits: {
    label: "Limits and stop",
    about: "Brakes on money going out. Every change is logged.",
  },
};

/** How many organisation payouts only we can let go. */
function useWaitingForUs(): number | undefined {
  return useQuery({
    queryKey: ["money-org-payouts", "waiting-count"],
    queryFn: async () => {
      const res = await fetch(`${ORG_PAYOUTS_ENDPOINT}?waitingFor=us&limit=1`);
      const page = await readListBody(
        res,
        orgPayoutListPageSchema,
        "Failed to count organisation payouts",
      );
      return page.pagination.total;
    },
    staleTime: 30_000,
  }).data;
}

function TabBody({
  tab,
  livePayoutsEnabled,
}: Readonly<{ tab: PayoutPageTab; livePayoutsEnabled: boolean }>) {
  switch (tab) {
    case "payouts":
      return <PayoutsList />;
    case "organisations":
      return <OrgPayoutsTab livePayoutsEnabled={livePayoutsEnabled} />;
    case "accounts":
      return <BankAccountsTab />;
    case "earnings":
      return <EarningsTab />;
    case "limits":
      return <PayoutLimitsTab />;
  }
}

/** Every part of Payouts, one tab each in the URL (`?tab=`), for a viewer who decides payouts. */
function PayoutTabs({
  livePayoutsEnabled,
}: Readonly<{ livePayoutsEnabled: boolean }>) {
  const pathname = usePathname();
  const { filters } = useListParams({ filterKeys: TAB_KEYS });
  const tab = PAYOUT_PAGE_TABS.find((key) => key === filters.tab) ?? "payouts";
  const waiting = useBackofficeNavCounts().data?.counts.payouts;
  const forUs = useWaitingForUs();
  const accounts = useNameChecks().data?.waiting;
  const counts: Partial<Record<PayoutPageTab, number>> = {
    payouts: waiting,
    organisations: forUs,
    accounts,
  };
  const tabs = PAYOUT_PAGE_TABS.map((value): SectionTab<PayoutPageTab> => ({
    value,
    label: TAB[value].label,
    count: counts[value],
  }));
  // Each tab owns its search and filters, so a switch starts the other one clean.
  const onChange = (value: string) =>
    replaceUrl(value === "payouts" ? pathname : `${pathname}?tab=${value}`);
  return (
    <>
      <PageHeader title="Payouts" description={TAB[tab].about} />
      <SectionTabs tabs={tabs} value={tab} onChange={onChange}>
        <TabBody tab={tab} livePayoutsEnabled={livePayoutsEnabled} />
      </SectionTabs>
    </>
  );
}

/** Payouts. A viewer who may only read is shown the payouts to experts alone. */
export function PayoutsPage({
  livePayoutsEnabled,
}: Readonly<{ livePayoutsEnabled: boolean }>) {
  const { can } = useBackofficeCapability();
  if (can("payouts.manage"))
    return <PayoutTabs livePayoutsEnabled={livePayoutsEnabled} />;
  return (
    <>
      <PageHeader title="Payouts" description={TAB.payouts.about} />
      <PayoutsList />
    </>
  );
}
