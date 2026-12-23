import type { BlogSubmissionStatus, Prisma } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { stageBlogStatusNotice } from "./status-notice";

/** What a notice needs of a submission's row. */
export const NOTICE_SELECT = {
  id: true,
  status: true,
  title: true,
  round: true,
  feedback: true,
  publishedPath: true,
  expertProfile: { select: { id: true, userId: true } },
} satisfies Prisma.BlogSubmissionSelect;

type NoticeRow = Prisma.BlogSubmissionGetPayload<{
  select: typeof NOTICE_SELECT;
}>;

export function stageNoticeFor(tx: Tx, row: NoticeRow) {
  return stageBlogStatusNotice(tx, {
    submissionId: row.id,
    status: row.status,
    title: row.title,
    round: row.round,
    authorUserId: row.expertProfile.userId,
    authorProfileId: row.expertProfile.id,
    feedback: row.feedback,
    publishedPath: row.publishedPath,
  });
}

/**
 * The one writer of a submission's status: a conditional update from `from`, narrowed by `where`,
 * with its notice on the same transaction. Null when no row matched, so nothing was written.
 */
export async function transitionBlogSubmission(
  tx: Tx,
  args: {
    id: string;
    from: BlogSubmissionStatus;
    where?: Prisma.BlogSubmissionWhereInput;
    data: Prisma.BlogSubmissionUpdateManyMutationInput & {
      status: BlogSubmissionStatus;
    };
  },
): Promise<{ attemptNotice: () => Promise<void> } | null> {
  const { count } = await tx.blogSubmission.updateMany({
    where: { AND: [args.where ?? {}, { id: args.id, status: args.from }] },
    data: args.data,
  });
  if (count === 0) return null;
  const row = await tx.blogSubmission.findUniqueOrThrow({
    where: { id: args.id },
    select: NOTICE_SELECT,
  });
  return { attemptNotice: await stageNoticeFor(tx, row) };
}
