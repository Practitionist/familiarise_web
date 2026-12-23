import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { BlogSubmissionReview } from "@/components/dashboard/backoffice/blog/BlogSubmissionReview";
import { requireBackofficePage } from "@/lib/auth-guard";
import { isId } from "@/schemas/common/id";

export const metadata: Metadata = { title: "Blog submission — Familiarise" };

/** One submission at its own URL. */
export default async function BackofficeBlogSubmissionPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; submissionId: string }> }>) {
  const { tree, submissionId } = await params;
  await requireBackofficePage("blog.review", tree);
  if (!isId(submissionId)) notFound();
  return <BlogSubmissionReview submissionId={submissionId} />;
}
