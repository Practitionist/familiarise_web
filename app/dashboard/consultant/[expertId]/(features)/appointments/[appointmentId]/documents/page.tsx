import { DocumentsWorkspacePage } from "@/components/documents/workspace/DocumentsWorkspacePage";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

export default async function AppointmentDocumentsPage({
  params,
}: Readonly<{
  params: Promise<{ expertId: string; appointmentId: string }>;
}>) {
  const { expertId, appointmentId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  return (
    <DocumentsWorkspacePage
      appointmentId={appointmentId}
      userId={access.userId}
      backHref={`/dashboard/consultant/${expertId}/appointments/${appointmentId}`}
      role="expert"
    />
  );
}
