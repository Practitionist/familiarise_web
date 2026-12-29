import VideoConfigPageClient from "@/components/dashboard/backoffice/VideoConfigPageClient";
import MaintenanceControls from "@/components/dashboard/MaintenanceControls";
import { UrlSectionTabs } from "@/components/dashboard/backoffice/money/money-parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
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
    <>
      <PageHeader
        title="Site settings"
        description="Settings that change the site for everyone."
      />
      <UrlSectionTabs
        tabs={[
          {
            value: "maintenance",
            label: "Open or closed",
            content: <MaintenanceControls />,
          },
          {
            value: "calls",
            label: "Call quality",
            content: <VideoConfigPageClient />,
            show: can(cap, "videoConfig.manage"),
          },
        ]}
      />
    </>
  );
}
