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
    <li className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-elevation-1 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="break-words font-medium text-foreground">
            {submission.title}
          </h3>
          <p className="text-xs text-muted-foreground">
            Version {submission.round}, sent {sentOn(submission.submittedAt)}
          </p>
        </div>
        <StatusBadge {...BLOG_SUBMISSION_STATUS[status]} />
      </div>
      {feedback && status !== "PUBLISHED" && (
        <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
          <p className="text-xs font-medium text-muted-foreground">
            {status === "SUBMITTED"
              ? "Feedback on your previous version"
              : "Feedback from our team"}
          </p>
          <p className="whitespace-pre-wrap break-words">{feedback}</p>
        </div>
      )}
      <SubmissionFiles files={submission.files} />
      <div className="flex flex-wrap gap-2">
        {publishedPath && (
          <Button size="sm" variant="outline" asChild>
            <Link href={publishedPath}>Read the article</Link>
          </Button>
        )}
        {status === "CHANGES_REQUESTED" && (
          <Button size="sm" onClick={onNewVersion}>
            Send a new version
          </Button>
        )}
        {open && (
          <ConfirmDialog
            trigger={
              <Button size="sm" variant="outline">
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
      </div>
    </li>
  );
}
