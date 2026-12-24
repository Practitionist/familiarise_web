import { DocumentsWorkspacePage } from "@/components/documents/workspace/DocumentsWorkspacePage";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

export default async function AppointmentDocumentsPage({
  params,
}: Readonly<{
  params: Promise<{ learnerId: string; appointmentId: string }>;
}>) {
  const { learnerId, appointmentId } = await params;
  const access = await requirePersonalProfileAccess("learner", learnerId);
  return (
    <DocumentsWorkspacePage
      appointmentId={appointmentId}
      userId={access.userId}
      backHref={`/dashboard/consultee/${learnerId}/appointments/${appointmentId}`}
      role="learner"
    />
  );
}
