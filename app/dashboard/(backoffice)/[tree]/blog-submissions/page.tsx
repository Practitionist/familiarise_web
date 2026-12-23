import { BlogSubmissionsList } from "@/components/dashboard/backoffice/blog/BlogSubmissionsList";
import { requireBackofficePage } from "@/lib/auth-guard";

/** Articles experts submitted for the blog. */
export default async function BackofficeBlogSubmissionsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  await requireBackofficePage("blog.review", (await params).tree);
  return <BlogSubmissionsList />;
}
