import { BlogWorkspace } from "@/components/dashboard/blog/BlogWorkspace";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";

/** /dashboard/consultant/[expertId]/blog: the expert's articles. The read is session-derived and owner-only. */
export default async function ExpertBlogPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  return (
    <>
      <DashboardHeader
        title="Write for the blog"
        description="Our team reads every article and asks for changes, approves it or declines it, and you get a notice each time. An approved article is edited and added to the blog by our team, and you see its address here once it is live."
      />
      <DashboardContent>
        {access.isInspecting ? (
          <p className="text-sm text-muted-foreground">
            Only the expert can see and send their articles. Staff review them
            under Blog submissions.
          </p>
        ) : (
          <BlogWorkspace />
        )}
      </DashboardContent>
    </>
  );
}
