import { BlogWorkspace } from "@/components/dashboard/blog/BlogWorkspace";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

/** /dashboard/expert/[expertId]/blog: the expert's articles. The read is session-derived and owner-only. */
export default async function ExpertBlogPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ expertId: string }>;
  searchParams: Promise<{ new?: string; article?: string }>;
}>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  if (access.isInspecting) {
    return (
      <>
        <DashboardHeader title="Write for the blog" />
        <DashboardContent>
          <p className="text-sm text-muted-foreground">
            Only the expert can see and send their articles. Staff review them
            under Blog submissions.
          </p>
        </DashboardContent>
      </>
    );
  }
  const query = await searchParams;
  return (
    <BlogWorkspace
      startOpen={query.new === "1"}
      focusArticle={query.article}
    />
  );
}
