"use client";

import { useId, useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Choice, TextArea } from "@/components/dashboard/form/fields";
import { Panel } from "@/components/dashboard/Panel";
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

const CHOICES: { value: BlogDecision; title: string; detail: string }[] = [
  {
    value: "APPROVED",
    title: "Approve",
    detail: "You publish it next, and paste its address here.",
  },
  {
    value: "CHANGES_REQUESTED",
    title: "Ask for changes",
    detail: "The expert sends a new version.",
  },
  {
    value: "DECLINED",
    title: "Decline",
    detail: "The expert is told why.",
  },
];

const SUBMIT_LABEL: Record<BlogDecision, string> = {
  APPROVED: "Approve",
  CHANGES_REQUESTED: "Ask for changes",
  DECLINED: "Decline",
};

function DecisionForm({
  submission,
  send,
}: Readonly<{ submission: StaffBlogSubmission; send: SendAction }>) {
  const [chosen, setChosen] = useState<BlogDecision | "">("");
  const [feedback, setFeedback] = useState("");
  const [internalNote, setInternalNote] = useState(
    submission.internalNote ?? "",
  );
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [declining, setDeclining] = useState(false);
  const feedbackId = useId();
  const adminOnly = submission.isSensitive && !submission.viewerIsAdmin;
  const capped = submission.round > MAX_CHANGE_ROUNDS;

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

  const submit = () => {
    if (!chosen) return;
    if (chosen !== "APPROVED" && feedback.trim() === "") {
      setError("Write feedback first: the expert reads it.");
      return;
    }
    setError(null);
    if (chosen === "DECLINED") setDeclining(true);
    else void decide(chosen);
  };

  const feedbackField = (
    <div className="space-y-1.5">
      <Label htmlFor={feedbackId}>Feedback to the expert (they read this)</Label>
      <Textarea
        id={feedbackId}
        rows={4}
        maxLength={4000}
        value={feedback}
        onChange={(e) => setFeedback(e.target.value)}
        {...invalidProps(error, `${feedbackId}-error`)}
      />
      <FieldError id={`${feedbackId}-error`} message={error} />
    </div>
  );

  return (
    <div className="space-y-4">
      <Choice
        legend="Your decision"
        hideLegend
        value={chosen}
        onChange={(next) => {
          setChosen(next);
          setError(null);
        }}
        options={CHOICES.map((choice) => ({
          ...choice,
          disabled:
            (choice.value === "APPROVED" && adminOnly) ||
            (choice.value === "CHANGES_REQUESTED" && capped),
          extra: feedbackField,
        }))}
      />
      {adminOnly && (
        <p className="text-sm text-muted-foreground">{ADMIN_ONLY_APPROVAL}</p>
      )}
      {capped && (
        <p className="text-sm text-muted-foreground">
          This expert has already answered {MAX_CHANGE_ROUNDS} change requests,
          so approve or decline.
        </p>
      )}
      <TextArea
        label="Note for the team (the expert never sees it)"
        optional
        hint="Saved with your decision."
        rows={2}
        maxLength={4000}
        value={internalNote}
        onChange={setInternalNote}
      />
      <div className="flex justify-end">
        <Button
          className="min-h-10"
          disabled={sending || !chosen}
          onClick={submit}
        >
          {chosen ? SUBMIT_LABEL[chosen] : "Choose a decision"}
        </Button>
      </div>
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
          <Button variant="outline" className="min-h-10">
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
      <Button type="submit" className="min-h-10" disabled={sending}>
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
      <Panel
        title={status === "APPROVED" ? "Publish" : "Your decision"}
        padded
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
      </Panel>
      {open && (
        <Panel title="Who may approve" padded>
          <FlagControl submission={submission} send={send} />
        </Panel>
      )}
    </>
  );
}
