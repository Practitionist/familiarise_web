import type { BlogSubmissionFileKind } from "@prisma/client";

import {
  BLOG_CONFIRMATIONS,
  BLOG_FILE_MAX_BYTES,
  BlogSubmissionInputSchema,
  MAX_IMAGES,
  blogFileMimeType,
  type BlogFileView,
  type BlogSubmissionInput,
  type ExpertBlogSubmission,
} from "./contract";

/** The expert form's state and its checks, against the schema the routes parse. Client-safe. */

export interface SubmissionDraft {
  title: string;
  summary: string;
  category: string;
  subcategory: string;
  sources: string;
  authorBio: string;
  containsAdvice: boolean;
  articleFileId: string;
  imageFileIds: string[];
  confirmsOwnWork: boolean;
  confirmsMayPublish: boolean;
}

export const EMPTY_DRAFT: SubmissionDraft = {
  title: "",
  summary: "",
  category: "",
  subcategory: "",
  sources: "",
  authorBio: "",
  containsAdvice: false,
  articleFileId: "",
  imageFileIds: [],
  confirmsOwnWork: false,
  confirmsMayPublish: false,
};

/** The images carried by the version under review, which a new version may keep. */
export function currentImages(
  submission: ExpertBlogSubmission,
): BlogFileView[] {
  return submission.files.filter(
    (file) => file.kind === "IMAGE" && file.round === submission.round,
  );
}

/** A new version starts from the last one; the article is uploaded again and both boxes are ticked again. */
export function draftFrom(submission: ExpertBlogSubmission): SubmissionDraft {
  return {
    ...EMPTY_DRAFT,
    title: submission.title,
    summary: submission.summary,
    category: submission.category,
    subcategory: submission.subcategory,
    sources: submission.sources ?? "",
    authorBio: submission.authorBio,
    imageFileIds: currentImages(submission).map((file) => file.id),
  };
}

export type DraftField = keyof SubmissionDraft;
export type DraftErrors = Partial<Record<DraftField, string>>;

const MESSAGES: Record<DraftField, string> = {
  title: "Add a title of up to 120 characters.",
  summary: "Add a one-sentence summary of up to 300 characters.",
  category: "Choose a category.",
  subcategory: "Choose a topic from this category.",
  sources: "Keep the sources under 3,000 characters.",
  authorBio: "Add a short bio of up to 300 characters.",
  containsAdvice: "Say whether the article gives advice.",
  articleFileId: "Upload your article file and choose it.",
  imageFileIds: `Choose at most ${MAX_IMAGES} images.`,
  confirmsOwnWork: "Tick this box to submit.",
  confirmsMayPublish: "Tick this box to submit.",
};

const isField = (value: unknown): value is DraftField =>
  typeof value === "string" && Object.hasOwn(MESSAGES, value);

export function parseDraft(
  draft: SubmissionDraft,
):
  | { ok: true; input: BlogSubmissionInput }
  | { ok: false; errors: DraftErrors } {
  const parsed = BlogSubmissionInputSchema.safeParse({
    ...draft,
    confirmationVersion: BLOG_CONFIRMATIONS.version,
  });
  if (parsed.success) return { ok: true, input: parsed.data };
  const errors: DraftErrors = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (isField(field)) errors[field] = MESSAGES[field];
  }
  // The topic check runs only once every field parses, so it is repeated here.
  if (!draft.subcategory) errors.subcategory = MESSAGES.subcategory;
  return { ok: false, errors };
}

/** Why a chosen file cannot be uploaded, before any request; null when it can. */
export function fileProblem(
  kind: BlogSubmissionFileKind,
  file: { name: string; size: number },
): string | null {
  if (!blogFileMimeType(kind, file.name)) {
    return kind === "ARTICLE"
      ? `${file.name} is not a .docx or .md file.`
      : `${file.name} is not a JPG, PNG or WebP image.`;
  }
  if (file.size === 0) return `${file.name} is empty.`;
  if (file.size > BLOG_FILE_MAX_BYTES[kind]) {
    const megabytes = Math.round(BLOG_FILE_MAX_BYTES[kind] / (1024 * 1024));
    return `${file.name} is larger than ${megabytes} MB.`;
  }
  return null;
}
