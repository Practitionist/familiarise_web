import "server-only";

import type { BlogSubmissionStatus, Prisma } from "@prisma/client";

import type { PageParams } from "@/lib/backoffice/list-paging";
import { PENDING_BLOG_SUBMISSION_WHERE } from "@/lib/backoffice/queue-predicates";
import prisma from "@/lib/prisma";
import {
  MAX_OPEN_SUBMISSIONS,
  type ExpertBlogSubmissionsResponse,
  type StaffBlogSubmission,
  type StaffBlogSubmissionsResponse,
} from "./contract";
import { BLOG_FILE_SELECT, blogFileView } from "./files";
import { approvedAuthor, openSubmissionsOf } from "./submit";

/** The newest submissions the expert's page lists. */
const SUBMISSIONS_LISTED = 100;

const VIEW_SELECT = {
  id: true,
  status: true,
  title: true,
  summary: true,
  category: true,
  subcategory: true,
  sources: true,
  authorBio: true,
  round: true,
  submittedAt: true,
  decidedAt: true,
  feedback: true,
  publishedPath: true,
  publishedAt: true,
  createdAt: true,
  files: { select: BLOG_FILE_SELECT, orderBy: { id: "asc" } },
} satisfies Prisma.BlogSubmissionSelect;

type ViewRow = Prisma.BlogSubmissionGetPayload<{ select: typeof VIEW_SELECT }>;

function toView(row: ViewRow) {
  return {
    id: row.id,
    status: row.status,
    title: row.title,
    summary: row.summary,
    category: row.category,
    subcategory: row.subcategory,
    sources: row.sources,
    authorBio: row.authorBio,
    round: row.round,
    submittedAt: row.submittedAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    feedback: row.feedback,
    publishedPath: row.publishedPath,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    files: row.files.map(blogFileView),
  };
}

const AUTHOR_SELECT = {
  select: { id: true, user: { select: { id: true, name: true } } },
} satisfies Prisma.ExpertProfileDefaultArgs;

const toAuthor = (profile: {
  id: string;
  user: { id: string; name: string };
}) => ({
  expertProfileId: profile.id,
  userId: profile.user.id,
  name: profile.user.name,
});

/** The caller's own submissions, newest first, and the files they have not submitted yet. */
export async function readOwnBlogSubmissions(
  userId: string,
): Promise<ExpertBlogSubmissionsResponse> {
  const [rows, pending, author] = await Promise.all([
    prisma.blogSubmission.findMany({
      relationLoadStrategy: "join",
      where: { expertProfile: { userId } },
      orderBy: { createdAt: "desc" },
      take: SUBMISSIONS_LISTED,
      select: VIEW_SELECT,
    }),
    prisma.blogSubmissionFile.findMany({
      where: { uploadedByUserId: userId, submissionId: null },
      orderBy: { id: "asc" },
      select: BLOG_FILE_SELECT,
    }),
    approvedAuthor(prisma, userId),
  ]);
  const open = author
    ? await prisma.blogSubmission.count({ where: openSubmissionsOf(author.id) })
    : 0;
  return {
    submissions: rows.map(toView),
    pendingFiles: pending.map(blogFileView),
    canSubmit: author !== null && open < MAX_OPEN_SUBMISSIONS,
    isApprovedExpert: author !== null,
  };
}

/** One page of submissions, longest waiting first; without a status, the set the nav badge counts. */
export async function readBlogSubmissionQueue(
  status: BlogSubmissionStatus | undefined,
  { page, limit, skip }: PageParams,
): Promise<StaffBlogSubmissionsResponse> {
  const where = status ? { status } : PENDING_BLOG_SUBMISSION_WHERE;
  const [rows, total] = await Promise.all([
    prisma.blogSubmission.findMany({
      relationLoadStrategy: "join",
      where,
      orderBy: [{ submittedAt: "asc" }, { id: "asc" }],
      take: limit,
      skip,
      select: {
        id: true,
        status: true,
        title: true,
        category: true,
        subcategory: true,
        isSensitive: true,
        round: true,
        submittedAt: true,
        expertProfile: AUTHOR_SELECT,
      },
    }),
    prisma.blogSubmission.count({ where }),
  ]);
  return {
    submissions: rows.map(({ expertProfile, submittedAt, ...row }) => ({
      ...row,
      submittedAt: submittedAt.toISOString(),
      author: toAuthor(expertProfile),
    })),
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasMore: skip + limit < total,
    },
  };
}

/** One submission with every version's files, for its review page; null when the id names none. */
export async function readBlogSubmission(
  id: string,
  viewerRole: string,
): Promise<StaffBlogSubmission | null> {
  const row = await prisma.blogSubmission.findUnique({
    relationLoadStrategy: "join",
    where: { id },
    select: {
      ...VIEW_SELECT,
      isSensitive: true,
      internalNote: true,
      decidedById: true,
      confirmedAt: true,
      confirmationVersion: true,
      expertProfile: AUTHOR_SELECT,
    },
  });
  if (!row) return null;
  return {
    ...toView(row),
    isSensitive: row.isSensitive,
    internalNote: row.internalNote,
    decidedById: row.decidedById,
    confirmedAt: row.confirmedAt.toISOString(),
    confirmationVersion: row.confirmationVersion,
    author: toAuthor(row.expertProfile),
    viewerIsAdmin: viewerRole === "ADMIN",
  };
}
