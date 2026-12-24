import { DashboardEvidencePage } from "@/app/support/_components/DashboardEvidencePage";
export default async function EvidencePage({
  params,
}: Readonly<{ params: Promise<{ learnerId: string; requestId: string }> }>) {
  const { learnerId, requestId } = await params;
  return (
    <DashboardEvidencePage
      requestId={requestId}
      basePath={`/dashboard/consultee/${learnerId}`}
    />
  );
}
