"use client";

import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { ExpertSettingsSectionPage } from "../settings/ExpertSettingsLoader";
import { AvailabilityForm } from "./AvailabilityForm";

/**
 * /dashboard/consultant/[expertId]/availability — the hours an expert
 * publishes. A top-level destination rather than a Settings tab:
 * it is a daily work surface, not a preference, which is where Calendly and
 * Cal.com put it too.
 */
export default function AvailabilityPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  return (
    <>
      <DashboardHeader
        title="Availability"
        subtitle="The hours people can book you for, in your schedule's time zone"
      />
      <ExpertSettingsSectionPage params={params}>
        {(expert) => <AvailabilityForm expert={expert} />}
      </ExpertSettingsSectionPage>
    </>
  );
}
