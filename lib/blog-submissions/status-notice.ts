import type { BlogSubmissionStatus } from "@prisma/client";

import type { Tx } from "@/lib/prisma";

/** One status change, as the author's bell and email would describe it. */
export interface BlogStatusChange {
  submissionId: string;
  status: BlogSubmissionStatus;
  title: string;
  authorUserId: string;
  authorProfileId: string;
  feedback: string | null;
  publishedPath: string | null;
}

/**
 * The one place a status-change notice is staged: every transition, a first submission included,
 * calls it on its own transaction and runs the returned attempt after the commit. It sends nothing yet.
 */
export async function stageBlogStatusNotice(
  _tx: Tx,
  _change: BlogStatusChange,
): Promise<() => Promise<void>> {
  return async () => undefined;
}
