"use client";

import { ExpertSettingsSectionPage } from "../ExpertSettingsLoader";
import { BookingRequestsForm } from "./BookingRequestsForm";
import { ReliabilityCard } from "./ReliabilityCard";

/** /settings/booking — the Booking mode section of the hub. */
export default function BookingSettingsPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  return (
    <ExpertSettingsSectionPage params={params}>
      {(expert) => (
        <div className="space-y-6">
          <BookingRequestsForm expert={expert} />
          <ReliabilityCard expertId={expert.id} />
        </div>
      )}
    </ExpertSettingsSectionPage>
  );
}
