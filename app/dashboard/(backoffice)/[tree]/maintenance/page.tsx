import VideoConfigPageClient from "@/components/dashboard/backoffice/VideoConfigPageClient";
import MaintenanceControls from "@/components/dashboard/MaintenanceControls";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { UrlTabs } from "@/components/dashboard/UrlTabs";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";

/** The two settings that change the whole site: taking it offline, and call quality. */
export default async function BackofficeMaintenancePage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { cap } = await requireBackofficePage(
    "maintenance.manage",
    (await params).tree,
  );
  return (
    <div className="space-y-6">
      <PageHeader title="Site settings" />
      <UrlTabs
        tabs={[
          {
            value: "maintenance",
            label: "Maintenance",
            content: <MaintenanceControls />,
          },
          {
            value: "calls",
            label: "Call quality",
            content: <VideoConfigPageClient embedded />,
            show: can(cap, "videoConfig.manage"),
          },
        ]}
      />
    </div>
  );
}
