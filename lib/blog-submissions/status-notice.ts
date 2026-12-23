import type { BlogSubmissionStatus } from "@prisma/client";

import { EMAIL_BUDGET_MS } from "@/lib/email/config";
import { attemptStaged } from "@/lib/email/send-to-recipients";
import { stageBlogSubmissionStatusEmail } from "@/lib/email/senders/people";
import { attemptTrigger } from "@/lib/novu/outbox";
import { stageBell } from "@/lib/novu/stage-bell";
import {
  NOVU_WORKFLOWS,
  notificationScope,
  type BlogSubmissionStatusPayload,
} from "@/lib/novu/workflows";
import type { Tx } from "@/lib/prisma";
import { blogPageHref } from "./links";

/** One status change, as the author's bell and email would describe it. */
export interface BlogStatusChange {
  submissionId: string;
  status: BlogSubmissionStatus;
  title: string;
  round: number;
  authorUserId: string;
  authorProfileId: string;
  feedback: string | null;
  publishedPath: string | null;
}

/** A bell is one line of text; the email and the page carry the whole note. */
const BELL_NOTE_LENGTH = 200;

function bellNote(change: BlogStatusChange): string | undefined {
  const note = change.status === "PUBLISHED" ? null : change.feedback?.trim();
  if (!note) return undefined;
  return note.length > BELL_NOTE_LENGTH
    ? `${note.slice(0, BELL_NOTE_LENGTH)}…`
    : note;
}

/**
 * The one place a status-change notice is staged: every transition, a first submission included,
 * calls it on its own transaction and runs the returned attempt after the commit. SUBMITTED tells
 * the author nothing.
 */
export async function stageBlogStatusNotice(
  tx: Tx,
  change: BlogStatusChange,
): Promise<() => Promise<void>> {
  const { status, submissionId } = change;
  if (status === "SUBMITTED") return async () => undefined;

  const url =
    status === "PUBLISHED" && change.publishedPath
      ? change.publishedPath
      : blogPageHref(change.authorProfileId);
  const message = bellNote(change);
  const bell = await stageBell(tx, {
    workflowId: NOVU_WORKFLOWS.BLOG_SUBMISSION_STATUS,
    recipients: [change.authorUserId],
    dedupeKey: `blog-submission:${submissionId}:${status}:${change.round}`,
    entityRef: `blog-submission:${submissionId}`,
    payload: {
      ...notificationScope(null),
      status,
      title: change.title,
      ...(message ? { message } : {}),
      dashboardUrl: url,
    } satisfies BlogSubmissionStatusPayload,
  });
  const emails = await stageBlogSubmissionStatusEmail(tx, {
    submissionId,
    authorUserId: change.authorUserId,
    status,
    title: change.title,
    feedback: change.feedback,
    url,
  });

  return async () => {
    await Promise.all([
      bell ? attemptTrigger(bell) : undefined,
      emails.length > 0
        ? attemptStaged(
            emails,
            "BLOG_SUBMISSION_STATUS",
            EMAIL_BUDGET_MS.LIFECYCLE,
          )
        : undefined,
    ]);
  };
}
