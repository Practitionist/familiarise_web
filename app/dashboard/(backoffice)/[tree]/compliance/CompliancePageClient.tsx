"use client";

import { usePathname, useSearchParams } from "next/navigation";

import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { LinkTabs } from "@/components/dashboard/LinkTabs";
import { PageHeader } from "@/components/dashboard/PageScaffold";

import { BreachesTab } from "./BreachesTab";
import { ErasureTab } from "./ErasureTab";
import { GrievanceSummary } from "./GrievanceSummary";

/** Personal-data obligations: erasure requests, data breaches and the monthly complaints report. */
export function CompliancePageClient() {
  const pathname = usePathname() ?? "";
  const requested = useSearchParams()?.get("tab");
  const tab =
    requested === "breaches" || requested === "grievances"
      ? requested
      : "erasure";
  const queues = useBackofficeNavCounts({ detail: true }).data?.queues;
  const href = (value: string) =>
    value === "erasure" ? pathname : `${pathname}?tab=${value}`;

  return (
    <div>
      <PageHeader
        title="Data and privacy"
        description="What the privacy law asks of us, longest wait first."
      />
      <LinkTabs
        current={href(tab)}
        tabs={[
          {
            label: "Erase requests",
            href: href("erasure"),
            count: queues?.erasures?.count,
          },
          {
            label: "Breaches",
            href: href("breaches"),
            count: queues?.breaches?.count,
          },
          { label: "Complaints report", href: href("grievances") },
        ]}
      />
      {tab === "erasure" && <ErasureTab />}
      {tab === "breaches" && <BreachesTab />}
      {tab === "grievances" && <GrievanceSummary />}
    </div>
  );
}
