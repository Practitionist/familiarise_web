import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readBookedTimes } from "@/lib/data/expert-booked-times";
import { AvailabilityLoader } from "./AvailabilityForm";

/**
 * /dashboard/expert/[expertId]/availability — the hours an expert
 * publishes. A top-level destination rather than a Settings tab:
 * it is a daily work surface, not a preference, which is where Calendly and
 * Cal.com put it too.
 */
export default async function AvailabilityPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  await requirePersonalProfileAccess("expert", expertId);
  const bookings = await readBookedTimes(expertId);

  return (
    <>
      <DashboardHeader
        title="Availability"
        subtitle="The hours people can book you for, in your schedule's time zone"
      />
      <AvailabilityLoader expertId={expertId} bookings={bookings} />
    </>
  );
}
