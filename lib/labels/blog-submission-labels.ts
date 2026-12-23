import type { BlogSubmissionStatus } from "@prisma/client";

import { BLOG_CATEGORIES } from "@/lib/blog/categories";
import type { Tone } from "@/lib/ui/tone";

/** The one status map of blog submissions, for the expert's page and the staff queue. */
export const BLOG_SUBMISSION_STATUS: Record<
  BlogSubmissionStatus,
  { label: string; tone: Tone }
> = {
  SUBMITTED: { label: "In review", tone: "info" },
  CHANGES_REQUESTED: { label: "Changes requested", tone: "warning" },
  APPROVED: { label: "Approved", tone: "success" },
  DECLINED: { label: "Declined", tone: "critical" },
  PUBLISHED: { label: "Published", tone: "success" },
};

/** "Category / Topic"; the stored ids when the taxonomy no longer lists them. */
export function blogTopicTitle(filed: {
  category: string;
  subcategory: string;
}): string {
  const category = BLOG_CATEGORIES.find((entry) => entry.id === filed.category);
  const topic = category?.subcategories.find(
    (entry) => entry.id === filed.subcategory,
  );
  return `${category?.title ?? filed.category} / ${topic?.title ?? filed.subcategory}`;
}
