"use client";

import Link from "next/link";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import type { ExpertBlogSubmission } from "@/lib/blog-submissions/contract";
import { BLOG_SUBMISSION_STATUS } from "@/lib/labels/blog-submission-labels";

import { SubmissionFiles } from "./SubmissionFiles";

const sentOn = (iso: string) =>
  new Intl.DateTimeFormat("en-IN", { dateStyle: "medium" }).format(
    new Date(iso),
  );

/** One of the expert's own submissions, with what they can still do with it. */
export function SubmissionCard({
  submission,
  onNewVersion,
  onWithdraw,
}: Readonly<{
  submission: ExpertBlogSubmission;
  onNewVersion: () => void;
  onWithdraw: () => Promise<void>;
}>) {
  const { status, feedback, publishedPath } = submission;
  const open = status === "SUBMITTED" || status === "CHANGES_REQUESTED";
  return (
    <li
      id={`article-${submission.id}`}
      tabIndex={-1}
      className="scroll-mt-20 space-y-2 px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-5"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-48">
          <h3 className="break-words text-sm font-medium text-foreground">
            {submission.title}
          </h3>
          <p className="text-[13px] text-muted-foreground">
            Version {submission.round}, sent {sentOn(submission.submittedAt)}
          </p>
        </div>
        <StatusBadge {...BLOG_SUBMISSION_STATUS[status]} withDot />
        {(publishedPath || open) && (
          <div className="flex flex-wrap items-center gap-2">
            {publishedPath && (
              <Button variant="outline" className="min-h-10" asChild>
                <Link href={publishedPath}>Read the article</Link>
              </Button>
            )}
            {open && (
              <ConfirmDialog
                trigger={
                  <Button variant="ghost" className="min-h-10">
                    Withdraw
                  </Button>
                }
                title="Withdraw this article?"
                description={`"${submission.title}" and its files will be deleted. This cannot be undone.`}
                confirmLabel="Withdraw"
                cancelLabel="Keep it"
                tone="destructive"
                onConfirm={onWithdraw}
              />
            )}
            {status === "CHANGES_REQUESTED" && (
              <Button className="min-h-10" onClick={onNewVersion}>
                Send a new version
              </Button>
            )}
          </div>
        )}
      </div>
      <SubmissionFiles files={submission.files} />
      {feedback && status !== "PUBLISHED" && (
        <div className="rounded-lg bg-muted px-3 py-2 text-sm">
          <p className="text-xs font-medium text-muted-foreground">
            {status === "SUBMITTED"
              ? "Feedback on your previous version"
              : "Feedback from our team"}
          </p>
          <p className="whitespace-pre-wrap break-words">{feedback}</p>
        </div>
      )}
    </li>
  );
}
