"use client";

import { useId, useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { FieldError, invalidProps } from "@/components/ui/field-error";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  BLOG_PATH_PATTERN,
  BLOG_SUBMISSION_ENDPOINTS,
  MAX_CHANGE_ROUNDS,
  type BlogDecision,
  type StaffBlogSubmission,
} from "@/lib/blog-submissions/contract";

/** What a staff request answered when it refused. */
export interface Refused {
  message: string;
  code: string | null;
}

export type SendAction = (
  url: string,
  body: object,
  done: string,
) => Promise<Refused | null>;

const ADMIN_ONLY_APPROVAL =
  "This article has financial, tax, legal or health advice, so only an admin can approve it. You can still ask for changes or decline it.";

function DecisionForm({
  submission,
  send,
}: Readonly<{ submission: StaffBlogSubmission; send: SendAction }>) {
  const [feedback, setFeedback] = useState("");
  const [internalNote, setInternalNote] = useState(
    submission.internalNote ?? "",
  );
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [declining, setDeclining] = useState(false);
  const feedbackId = useId();
  const noteId = useId();
  const adminId = useId();
  const capId = useId();
  const adminOnly = submission.isSensitive && !submission.viewerIsAdmin;
  const capped = submission.round > MAX_CHANGE_ROUNDS;

  const hasFeedback = () => {
    const written = feedback.trim() !== "";
    setError(written ? null : "Write feedback first: the expert reads it.");
    return written;
  };

  const decide = async (decision: BlogDecision) => {
    setSending(true);
    const refused = await send(
      BLOG_SUBMISSION_ENDPOINTS.review(submission.id),
      {
        decision,
        round: submission.round,
        feedback: feedback.trim() || undefined,
        internalNote: internalNote.trim() || undefined,
      },
      DECIDED[decision],
    );
    setSending(false);
    return refused;
  };

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={feedbackId}>
          Feedback to the expert (they read this)
        </Label>
        <Textarea
          id={feedbackId}
          rows={5}
          maxLength={4000}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          {...invalidProps(error, `${feedbackId}-error`)}
        />
        <p className="text-xs text-muted-foreground">
          Required to request changes or to decline.
        </p>
        <FieldError id={`${feedbackId}-error`} message={error} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={noteId}>Internal note (the expert never sees it)</Label>
        <Textarea
          id={noteId}
          rows={2}
          maxLength={4000}
          value={internalNote}
          onChange={(e) => setInternalNote(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Saved with your decision.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={sending || adminOnly}
          aria-describedby={adminOnly ? adminId : undefined}
          onClick={() => {
            setError(null);
            void decide("APPROVED");
          }}
        >
          Approve
        </Button>
        <Button
          variant="outline"
          disabled={sending || capped}
          aria-describedby={capped ? capId : undefined}
          onClick={() => {
            if (hasFeedback()) void decide("CHANGES_REQUESTED");
          }}
        >
          Request changes
        </Button>
        <Button
          variant="destructive"
          disabled={sending}
          onClick={() => setDeclining(hasFeedback())}
        >
          Decline
        </Button>
        <ConfirmDialog
          open={declining}
          onOpenChange={setDeclining}
          title="Decline this article?"
          description="The expert is told and reads your feedback. This cannot be undone."
          confirmLabel="Decline article"
          tone="destructive"
          onConfirm={async () => {
            const refused = await decide("DECLINED");
            if (refused) throw new Error(refused.message);
          }}
        />
      </div>
      {adminOnly && (
        <p id={adminId} className="text-sm text-muted-foreground">
          {ADMIN_ONLY_APPROVAL}
        </p>
      )}
      {capped && (
        <p id={capId} className="text-sm text-muted-foreground">
          This expert has already answered {MAX_CHANGE_ROUNDS} change requests,
          so approve or decline.
        </p>
      )}
    </div>
  );
}

const DECIDED: Record<BlogDecision, string> = {
  APPROVED: "Article approved",
  CHANGES_REQUESTED: "Changes requested",
  DECLINED: "Article declined",
};

function FlagControl({
  submission,
  send,
}: Readonly<{ submission: StaffBlogSubmission; send: SendAction }>) {
  const { isSensitive, viewerIsAdmin } = submission;
  if (isSensitive && !viewerIsAdmin) {
    return (
      <p className="text-sm text-muted-foreground">
        Marked as financial, tax, legal or health advice. Only an admin can
        clear it.
      </p>
    );
  }
  const label = isSensitive ? "Clear the advice flag" : "Mark as advice";
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        {isSensitive
          ? "Marked as financial, tax, legal or health advice: only an admin can approve it."
          : "Not marked as advice. Mark it if it gives financial, tax, legal or health advice; only an admin can then approve it."}
      </p>
      <ConfirmDialog
        trigger={
          <Button size="sm" variant="outline">
            {label}
          </Button>
        }
        title={`${label}?`}
        requireReason={{ label: "Reason" }}
        confirmLabel={label}
        onConfirm={async ({ reason }) => {
          const refused = await send(
            BLOG_SUBMISSION_ENDPOINTS.sensitivity(submission.id),
            { isSensitive: !isSensitive, reason },
            isSensitive ? "Flag cleared" : "Marked as advice",
          );
          if (refused) throw new Error(refused.message);
        }}
      />
    </div>
  );
}

function PublishForm({
  submission,
  send,
}: Readonly<{ submission: StaffBlogSubmission; send: SendAction }>) {
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const pathId = useId();
  return (
    <form
      noValidate
      className="space-y-3"
      onSubmit={async (event) => {
        event.preventDefault();
        const publishedPath = path.trim();
        if (!BLOG_PATH_PATTERN.test(publishedPath)) {
          setError("Use the article's address, like /blog/my-title.");
          return;
        }
        setError(null);
        setSending(true);
        // Published is final and tells the expert, so a mistyped address is refused first.
        const page = await fetch(publishedPath, { method: "HEAD" }).catch(
          () => null,
        );
        if (page?.status === 404) {
          setError(
            "No article is live at this address. Check the spelling, or wait for the release.",
          );
          setSending(false);
          return;
        }
        const refused = await send(
          BLOG_SUBMISSION_ENDPOINTS.publish(submission.id),
          { publishedPath },
          "Marked as published",
        );
        setError(refused?.message ?? null);
        setSending(false);
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor={pathId}>Address of the live article</Label>
        <Input
          id={pathId}
          value={path}
          placeholder="/blog/my-title"
          onChange={(e) => setPath(e.target.value)}
          {...invalidProps(error, `${pathId}-error`)}
        />
        <p className="text-xs text-muted-foreground">
          Add it once the article is live. The expert is told and given the
          link.
        </p>
        <FieldError id={`${pathId}-error`} message={error} />
      </div>
      <Button type="submit" disabled={sending}>
        Mark published
      </Button>
    </form>
  );
}

/** What a reviewer can do in the submission's current status. */
export function BlogSubmissionActions({
  submission,
  send,
}: Readonly<{ submission: StaffBlogSubmission; send: SendAction }>) {
  const { status } = submission;
  const open = status === "SUBMITTED" || status === "CHANGES_REQUESTED";
  return (
    <>
      {open && (
        <Section variant="card" title="Who may approve">
          <FlagControl submission={submission} send={send} />
        </Section>
      )}
      <Section
        variant="card"
        title={status === "APPROVED" ? "Publish" : "Decision"}
      >
        {status === "SUBMITTED" && (
          // A fresh form per version, so nothing typed about one is sent for the next.
          <DecisionForm
            key={submission.round}
            submission={submission}
            send={send}
          />
        )}
        {status === "APPROVED" && (
          <PublishForm submission={submission} send={send} />
        )}
        {status === "CHANGES_REQUESTED" && (
          <p className="text-sm text-muted-foreground">
            Waiting for the expert&apos;s new version.
          </p>
        )}
        {status === "DECLINED" && (
          <p className="text-sm text-muted-foreground">
            Declined. The files are deleted 180 days after the decision.
          </p>
        )}
        {status === "PUBLISHED" && submission.publishedPath && (
          <p className="break-words text-sm">
            Published at{" "}
            <a
              href={submission.publishedPath}
              className="underline underline-offset-2"
            >
              {submission.publishedPath}
            </a>
          </p>
        )}
      </Section>
    </>
  );
}
