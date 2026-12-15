import { AnnouncementsPage } from "@/components/dashboard/shared/AnnouncementsPage";
import { requireBackofficePage } from "@/lib/auth-guard";

export default async function BackofficeAnnouncementsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page gates itself: hiding it from the sidebar is not access control.
  await requireBackofficePage("announcements.manage", (await params).tree);
  return <AnnouncementsPage />;
}
