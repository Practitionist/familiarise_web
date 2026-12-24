import { RecordingSessionsPage } from "@/components/recordings/RecordingSessionsPage";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

export default async function AppointmentRecordingsPage({
  params,
}: Readonly<{
  params: Promise<{ expertId: string; appointmentId: string }>;
}>) {
  const { expertId, appointmentId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  return (
    <RecordingSessionsPage
      appointmentId={appointmentId}
      userId={access.userId}
      backHref={`/dashboard/consultant/${expertId}/appointments/${appointmentId}`}
      role="host"
    />
  );
}
