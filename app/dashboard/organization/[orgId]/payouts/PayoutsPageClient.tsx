"use client";

/**
 * Payouts: what hosting earns and where it goes. The tab is in the address, and
 * the values old links carry still open the right one.
 */
import { useQuery } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import { ExpertPayoutRoutingPanel } from "./ExpertPayoutRoutingPanel";
import { OrgEarningsPanel } from "./OrgEarningsPanel";
import { PayoutAccountPanel } from "./PayoutAccountPanel";
import { PayoutRunsPanel } from "./PayoutRunsPanel";
import { RateCardsPanel } from "./RateCardsPanel";

const TABS = [
  { value: "payouts", label: "Payouts" },
  { value: "earnings", label: "Earnings" },
  { value: "shares", label: "Shares" },
  { value: "account", label: "Bank account" },
] as const;
type PayoutsTab = (typeof TABS)[number]["value"];

const EARLIER_NAMES = new Map<string | null, PayoutsTab>([
  ["runs", "payouts"],
  ["rate-cards", "shares"],
  ["payout-account", "account"],
]);
/** Sections that were anchors on the old page. */
const EARLIER_ANCHORS = new Map<string, PayoutsTab>([
  ["#earnings", "earnings"],
  ["#expert-routing", "shares"],
]);

export function payoutsTab(asked: string | null): PayoutsTab {
  const named = TABS.find((t) => t.value === asked)?.value;
  return named ?? EARLIER_NAMES.get(asked) ?? "payouts";
}

export function PayoutsPageClient({
  orgId,
  livePayoutsEnabled,
}: Readonly<{ orgId: string; livePayoutsEnabled: boolean }>) {
  const { can, orgName } = useOrgRole(orgId);
  const { allowed, isLoading } = useRequireOrgAccess(orgId, {
    permission: "payouts.read",
    canHost: true,
  });
  const router = useRouter();
  const tab = payoutsTab(useSearchParams().get("tab"));
  const org = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  }).data?.organization;

  const base = `/dashboard/organization/${orgId}/payouts`;
  useEffect(() => {
    const was = EARLIER_ANCHORS.get(window.location.hash);
    if (was) router.replace(`${base}?tab=${was}`);
  }, [router, base]);

  if (isLoading) return <TableSkeleton />;
  if (!allowed || !org) return null;

  const hrefOf = (value: PayoutsTab) =>
    value === "payouts" ? base : `${base}?tab=${value}`;
  const active = org.status === "ACTIVE";

  const panel = () => {
    switch (tab) {
      case "payouts":
        return (
          <PayoutRunsPanel
            orgId={orgId}
            canManage={can("payouts.manage") && active}
            canChangeAccount={can("payouts.account.manage") && active}
            livePayoutsEnabled={livePayoutsEnabled}
          />
        );
      case "earnings":
        return <OrgEarningsPanel orgId={orgId} />;
      case "shares":
        return (
          <>
            <RateCardsPanel
              orgId={orgId}
              orgName={orgName}
              canManage={can("payouts.manage") && active}
            />
            <ExpertPayoutRoutingPanel
              orgId={orgId}
              orgName={orgName}
              canManage={can("members.payoutRecipient.change") && active}
            />
            {!can("payouts.manage") && (
              <p className="text-sm text-muted-foreground">
                Only an owner or finance can change these.
              </p>
            )}
          </>
        );
      case "account":
        return (
          <PayoutAccountPanel
            orgId={orgId}
            canEdit={can("payouts.account.manage") && active}
          />
        );
    }
  };

  return (
    <>
      <DashboardHeader
        title="Payouts"
        description={`What ${orgName} earns from hosting, and where it goes.`}
      />
      <LinkTabs
        current={hrefOf(tab)}
        tabs={TABS.map((t) => ({ label: t.label, href: hrefOf(t.value) }))}
      />
      <DashboardContent>{panel()}</DashboardContent>
    </>
  );
}
