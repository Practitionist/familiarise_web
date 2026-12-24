import { DashboardEvidencePage } from "@/app/support/_components/DashboardEvidencePage";
export default async function EvidencePage({
  params,
}: Readonly<{ params: Promise<{ expertId: string; requestId: string }> }>) {
  const { expertId, requestId } = await params;
  return (
    <DashboardEvidencePage
      requestId={requestId}
      basePath={`/dashboard/consultant/${expertId}`}
    />
  );
}
