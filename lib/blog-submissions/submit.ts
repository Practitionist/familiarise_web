import "server-only";

import type { Prisma } from "@prisma/client";

import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import { Refusal } from "@/lib/errors/refusal";
import { newId } from "@/lib/ids/new-id";
import { reportSentryMessage } from "@/lib/observability/report";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { BLOG_SUBMISSIONS_BUCKET } from "@/lib/storage/bucket-policies";
import { deleteAsset } from "@/lib/supabase-storage-core";
import { MAX_OPEN_SUBMISSIONS, type BlogSubmissionInput } from "./contract";
import {
  NOTICE_SELECT,
  stageNoticeFor,
  transitionBlogSubmission,
} from "./transition";

/**
 * The expert's side of a blog submission: a first version, a new version after staff asked for
 * changes, and a withdrawal. The author's account row is locked first, so one author's writes and their erasure never overlap.
 */

/** Waiting for staff or for a new version; both count towards the author's cap. */
const OPEN_STATUSES = ["SUBMITTED", "CHANGES_REQUESTED"] as const;

export function openSubmissionsOf(
  expertProfileId: string,
): Prisma.BlogSubmissionWhereInput {
  return { expertProfileId, status: { in: [...OPEN_STATUSES] } };
}

/** The caller's expert profile when it may write for the blog: approved, and not a back-office account. */
export async function approvedAuthor(
  db: Pick<PrismaLike, "expertProfile">,
  userId: string,
): Promise<{ id: string } | null> {
  const profile = await db.expertProfile.findUnique({
    where: { userId },
    select: {
      id: true,
      verificationStatus: true,
      deletedAt: true,
      user: { select: { role: true } },
    },
  });
  const approved =
    profile?.verificationStatus === "VERIFIED" &&
    !profile.deletedAt &&
    !isBackofficeRole(profile.user.role);
  return approved ? { id: profile.id } : null;
}

const NOT_APPROVED = () =>
  new Refusal({
    code: "NOT_APPROVED_EXPERT",
    httpStatus: 403,
    userMessage: "Only an approved expert can write for the blog.",
  });

const NOT_FOUND = () =>
  new Refusal({
    code: "NOT_FOUND",
    httpStatus: 404,
    userMessage: "Submission not found",
  });

const FILES_UNAVAILABLE = () =>
  new Refusal({
    code: "FILES_UNAVAILABLE",
    userMessage:
      "One of these files is not yours or was already submitted. Reload and choose the files again.",
  });

/** Holds the author's account row against their other submissions and their erasure, then checks they may write. */
async function lockAuthor(tx: Tx, userId: string): Promise<{ id: string }> {
  const live = await lockUnerasedUserTx(tx, userId, "write");
  const author = live ? await approvedAuthor(tx, userId) : null;
  if (!author) throw NOT_APPROVED();
  return author;
}

/** The columns an expert writes; finance and declared advice always raise the flag, and nothing here clears it. */
function versionColumns(input: BlogSubmissionInput, now: Date) {
  return {
    title: input.title,
    summary: input.summary,
    category: input.category,
    subcategory: input.subcategory,
    sources: input.sources,
    authorBio: input.authorBio,
    ...(input.category === "finance" || input.containsAdvice
      ? { isSensitive: true }
      : {}),
    confirmedAt: now,
    confirmationVersion: input.confirmationVersion,
    submittedAt: now,
  };
}

/** Links exactly the named files to this version, or refuses: an article is always a new upload, an image may come from the version before. */
async function linkFiles(
  tx: Tx,
  args: {
    userId: string;
    submissionId: string;
    round: number;
    input: BlogSubmissionInput;
  },
): Promise<void> {
  const { userId, submissionId, round, input } = args;
  const link = (where: Prisma.BlogSubmissionFileWhereInput) =>
    tx.blogSubmissionFile.updateMany({
      where: { ...where, uploadedByUserId: userId },
      data: { submissionId, round },
    });
  const article = await link({
    id: input.articleFileId,
    kind: "ARTICLE",
    submissionId: null,
  });
  if (article.count !== 1) throw FILES_UNAVAILABLE();
  if (input.imageFileIds.length === 0) return;
  const images = await link({
    id: { in: input.imageFileIds },
    kind: "IMAGE",
    OR: [{ submissionId: null }, { submissionId, round: round - 1 }],
  });
  if (images.count !== input.imageFileIds.length) throw FILES_UNAVAILABLE();
}

/** Files a first version; refuses past the cap of open submissions. */
export async function createBlogSubmission(
  userId: string,
  input: BlogSubmissionInput,
): Promise<{ id: string; attemptNotice: () => Promise<void> }> {
  return prisma.$transaction(async (tx) => {
    const author = await lockAuthor(tx, userId);
    const open = await tx.blogSubmission.count({
      where: openSubmissionsOf(author.id),
    });
    if (open >= MAX_OPEN_SUBMISSIONS) {
      throw new Refusal({
        code: "OPEN_LIMIT",
        userMessage: `You already have ${MAX_OPEN_SUBMISSIONS} articles under review. Wait for a decision before you send another.`,
      });
    }
    const row = await tx.blogSubmission.create({
      data: {
        id: newId(),
        expertProfileId: author.id,
        ...versionColumns(input, new Date()),
      },
      select: NOTICE_SELECT,
    });
    await linkFiles(tx, { userId, submissionId: row.id, round: 1, input });
    return { id: row.id, attemptNotice: await stageNoticeFor(tx, row) };
  });
}

/** CHANGES_REQUESTED to SUBMITTED with a new article file; another expert's submission reads as not found. */
export async function resubmitBlogSubmission(
  userId: string,
  submissionId: string,
  input: BlogSubmissionInput,
): Promise<{ round: number; attemptNotice: () => Promise<void> }> {
  return prisma.$transaction(async (tx) => {
    const author = await lockAuthor(tx, userId);
    const current = await tx.blogSubmission.findFirst({
      where: { id: submissionId, expertProfileId: author.id },
      select: { round: true },
    });
    if (!current) throw NOT_FOUND();
    // The round cap holds because staff cannot ask for changes on the last one.
    const round = current.round + 1;
    const moved = await transitionBlogSubmission(tx, {
      id: submissionId,
      from: "CHANGES_REQUESTED",
      where: { expertProfileId: author.id, round: current.round },
      data: {
        ...versionColumns(input, new Date()),
        status: "SUBMITTED",
        round,
        decidedAt: null,
        decidedById: null,
      },
    });
    if (!moved) {
      throw new Refusal({
        code: "NOT_AWAITING_CHANGES",
        userMessage: "This article is not waiting for a new version.",
      });
    }
    await linkFiles(tx, { userId, submissionId, round, input });
    return { round, attemptNotice: moved.attemptNotice };
  });
}

/** Deletes an open submission and its files for its owner; a decided one is refused and another person's reads as not found. */
export async function withdrawBlogSubmission(
  userId: string,
  submissionId: string,
): Promise<void> {
  const owned = { id: submissionId, expertProfile: { userId } };
  const paths = await prisma.$transaction(async (tx) => {
    if (!(await lockUnerasedUserTx(tx, userId, "write"))) throw NOT_FOUND();
    const files = await tx.blogSubmissionFile.findMany({
      where: { submission: owned },
      select: { storagePath: true },
    });
    await tx.blogSubmissionFile.deleteMany({ where: { submission: owned } });
    // Conditional, so a decision that lands first keeps the row, and the throw keeps its files.
    const gone = await tx.blogSubmission.deleteMany({
      where: { ...owned, status: { in: [...OPEN_STATUSES] } },
    });
    if (gone.count === 1) return files.map((file) => file.storagePath);
    if (!(await tx.blogSubmission.count({ where: owned }))) throw NOT_FOUND();
    throw new Refusal({
      code: "ALREADY_DECIDED",
      userMessage:
        "This article has already been decided, so it cannot be withdrawn.",
    });
  });
  for (const path of paths) {
    if (await deleteAsset(BLOG_SUBMISSIONS_BUCKET, path)) continue;
    // The storage reconciler removes an object no row names.
    reportSentryMessage("Withdrawn blog file was not deleted", {
      subsystem: "storage",
      op: "withdrawBlogSubmission",
      level: "warning",
      extra: { bucket: BLOG_SUBMISSIONS_BUCKET, path },
    });
  }
}
