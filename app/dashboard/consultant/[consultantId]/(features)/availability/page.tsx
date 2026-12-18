"use client";

import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { ConsultantSettingsSectionPage } from "../settings/ConsultantSettingsLoader";
import { AvailabilityForm } from "./AvailabilityForm";

/**
 * /dashboard/consultant/[consultantId]/availability — the hours a consultant
 * publishes. A top-level destination rather than a Settings tab:
 * it is a daily work surface, not a preference, which is where Calendly and
 * Cal.com put it too.
 */
export default function AvailabilityPage({
  params,
}: Readonly<{ params: Promise<{ consultantId: string }> }>) {
  return (
    <>
      <DashboardHeader
        title="Availability"
        subtitle="The hours people can book you for. Each schedule type says which time zone its times are in."
      />
      <ConsultantSettingsSectionPage params={params}>
        {(consultant) => <AvailabilityForm consultant={consultant} />}
      </ConsultantSettingsSectionPage>
    </>
  );
}
