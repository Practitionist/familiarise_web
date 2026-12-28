import { NewsletterManagement } from "@/components/dashboard/backoffice/growth/NewsletterManagement";
import { UrlSectionTabs } from "@/components/dashboard/backoffice/money/money-parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { AnnouncementsPage } from "@/components/dashboard/shared/AnnouncementsPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";

/** One message to many people, on the site or by email: one tab each. */
export default async function BackofficeAnnouncementsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page gates itself: hiding it from the sidebar is not access control.
  const { cap } = await requireBackofficePage(
    "announcements.manage",
    (await params).tree,
  );
  return (
    <>
      <PageHeader
        title="Announcements"
        description="One message to many people: across the top of the site, or by email."
      />
      <UrlSectionTabs
        tabs={[
          {
            value: "site",
            label: "On the site",
            content: <AnnouncementsPage />,
          },
          {
            value: "newsletter",
            label: "Newsletter",
            content: <NewsletterManagement />,
            show: can(cap, "newsletter.manage"),
          },
        ]}
      />
    </>
  );
}
