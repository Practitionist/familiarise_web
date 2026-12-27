"use client";

import { PageHeader } from "@/components/dashboard/PageScaffold";
import { UrlTabs, type UrlTab } from "@/components/dashboard/UrlTabs";

import { BreachesTab } from "./BreachesTab";
import { ErasureTab } from "./ErasureTab";
import { GrievanceSummary } from "./GrievanceSummary";

const TABS: UrlTab[] = [
  { value: "erasure", label: "Erasure requests", content: <ErasureTab /> },
  { value: "breaches", label: "Data breaches", content: <BreachesTab /> },
  {
    value: "grievances",
    label: "Grievance summary",
    content: <GrievanceSummary />,
  },
];

/** Personal-data obligations: erasure requests, data breaches and the monthly grievance summary. */
export function CompliancePageClient() {
  return (
    <div className="space-y-6">
      <PageHeader title="Data and privacy" />
      <UrlTabs tabs={TABS} />
    </div>
  );
}
