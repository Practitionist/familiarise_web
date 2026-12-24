import { RecordingSessionsPage } from "@/components/recordings/RecordingSessionsPage";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

export default async function AppointmentRecordingsPage({
  params,
}: Readonly<{
  params: Promise<{ learnerId: string; appointmentId: string }>;
}>) {
  const { learnerId, appointmentId } = await params;
  const access = await requirePersonalProfileAccess("learner", learnerId);
  return (
    <RecordingSessionsPage
      appointmentId={appointmentId}
      userId={access.userId}
      backHref={`/dashboard/consultee/${learnerId}/appointments/${appointmentId}`}
      role="learner"
    />
  );
}
