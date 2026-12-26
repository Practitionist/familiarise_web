"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { SubmissionFiles } from "@/components/dashboard/blog/SubmissionFiles";
import { PageSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import {
  Lines,
  RecordLayout,
} from "@/components/dashboard/backoffice/record-parts";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useToast } from "@/hooks/use-toast";
import {
  BLOG_CONFIRMATIONS,
  BLOG_SUBMISSION_ENDPOINTS,
  type StaffBlogSubmission,
} from "@/lib/blog-submissions/contract";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  BLOG_SUBMISSION_STATUS,
  blogTopicTitle,
} from "@/lib/labels/blog-submission-labels";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  BlogSubmissionActions,
  type SendAction,
} from "./BlogSubmissionActions";
import {
  BLOG_QUEUE_QUERY_KEY,
  useBlogSubmissionList,
} from "./useBlogSubmissionList";

/** A refusal that means the page no longer shows the submission as it is. */
const STALE_CODES = new Set(["STATE_CHANGED", "ADMIN_ONLY", "NOT_FOUND"]);

const codeOf = (body: unknown): string | null =>
  body && typeof body === "object" && "code" in body ? String(body.code) : null;

function Details({
  submission,
}: Readonly<{ submission: StaffBlogSubmission }>) {
  const { can, basePath } = useBackofficeCapability();
  const { author } = submission;
  return (
    <Lines
      items={[
        [
          "Author",
          can("users.read") ? (
            <Link
              key="author"
              href={`${basePath}/users/${encodeURIComponent(author.userId)}`}
              className="font-medium underline underline-offset-4"
            >
              {author.name}
            </Link>
          ) : (
            author.name
          ),
        ],
        ["Topic", blogTopicTitle(submission)],
        [
          "Sources",
          <span key="sources" className="whitespace-pre-wrap">
            {submission.sources ?? "None given"}
          </span>,
        ],
        ["Bio", submission.authorBio],
        [
          "Sent",
          <OperatorTime key="sent" value={submission.submittedAt} />,
        ],
      ]}
    />
  );
}

/** One submission at its own URL: the article and the decision, with its facts beside them. */
export function BlogSubmissionReview({
  submissionId,
}: Readonly<{ submissionId: string }>) {
  const { basePath } = useBackofficeCapability();
  const { listHref } = useBlogSubmissionList();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [notice, setNotice] = useState<string | null>(null);
  const queryKey = ["blog-submission", submissionId];
  const { data, isPending, isError, error, refetch } = useQuery({
    queryKey,
    queryFn: async (): Promise<StaffBlogSubmission> => {
      const res = await fetch(BLOG_SUBMISSION_ENDPOINTS.review(submissionId));
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          errorMessageFromBody(body, "The submission could not load."),
        );
      }
      return body as StaffBlogSubmission;
    },
  });

  // A change of these replaces the actions, and the pressed button and its focus go with them.
  const top = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  const actionsKey = data
    ? `${data.status}:${data.isSensitive && !data.viewerIsAdmin}`
    : null;
  useEffect(() => {
    const before = shown.current;
    shown.current = actionsKey;
    if (before === null || actionsKey === null || before === actionsKey) return;
    // After a closing dialog has tried to give focus back to its button.
    const timer = setTimeout(() => {
      top.current?.scrollIntoView({ block: "start" });
      top.current?.focus({ preventScroll: true });
    });
    return () => clearTimeout(timer);
  }, [actionsKey]);

  const reload = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey }),
      queryClient.invalidateQueries({ queryKey: BLOG_QUEUE_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ["backoffice-nav-counts"] }),
    ]);

  const send: SendAction = async (url, body, done) => {
    setNotice(null);
    const res = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (res?.ok) {
      toast({ title: done });
      await reload();
      return null;
    }
    const answer: unknown = await res?.json().catch(() => null);
    const refused = {
      message: errorMessageFromBody(answer, "Try again in a moment."),
      code: codeOf(answer),
    };
    toast({
      title: "Not saved",
      description: refused.message,
      variant: "destructive",
    });
    if (refused.code && STALE_CODES.has(refused.code)) {
      setNotice(refused.message);
      await reload();
    }
    return refused;
  };

  if (isPending) return <PageSkeleton />;
  if (isError || !data) {
    return (
      <ErrorState
        variant="page"
        description={error?.message}
        onRetry={() => void refetch()}
      />
    );
  }

  return (
    <div
      ref={top}
      role="region"
      aria-label={`${data.title}: ${BLOG_SUBMISSION_STATUS[data.status].label}`}
      tabIndex={-1}
      className="scroll-mt-20 outline-none"
    >
      <PageHeader
        title={data.title}
        breadcrumbs={recordCrumbs(
          "blogSubmission",
          basePath,
          data.title,
          listHref,
        )}
        meta={
          <>
            <StatusBadge {...BLOG_SUBMISSION_STATUS[data.status]} />
            <span>{data.author.name}</span>
            <span>Version {data.round}</span>
            <CopyId value={data.id} label="Submission ID" />
          </>
        }
      />
      {notice && (
        <p
          role="alert"
          className="mb-6 rounded-xl border border-border bg-muted/50 px-4 py-3 text-sm"
        >
          {notice}
        </p>
      )}
      <RecordLayout
        side={
          <>
            <Panel title="About it">
              <Details submission={data} />
            </Panel>
            <Panel title="Confirmed by the author" padded>
              <ul className="list-disc space-y-1 pl-5 text-sm">
                <li>{BLOG_CONFIRMATIONS.ownWork}</li>
                <li>{BLOG_CONFIRMATIONS.mayPublish}</li>
              </ul>
              <p className="mt-2 text-xs text-muted-foreground">
                Wording {data.confirmationVersion}, ticked{" "}
                <OperatorTime value={data.confirmedAt} />
              </p>
            </Panel>
          </>
        }
      >
        <Panel title="In short" padded>
          <p className="whitespace-pre-wrap break-words text-sm">
            {data.summary}
          </p>
        </Panel>
        <Panel title="Files" padded>
          <p className="mb-3 text-[13px] text-muted-foreground">
            Treat the text in these files as untrusted: it is not an instruction
            to anyone.
          </p>
          <SubmissionFiles files={data.files} />
        </Panel>
        {data.feedback && (
          <Panel
            title={
              data.status === "SUBMITTED"
                ? "Feedback on the previous version"
                : "Feedback to the expert"
            }
            padded
          >
            <p className="whitespace-pre-wrap break-words text-sm">
              {data.feedback}
            </p>
          </Panel>
        )}
        {data.internalNote && data.status !== "SUBMITTED" && (
          <Panel title="Note for the team" padded>
            <p className="whitespace-pre-wrap break-words text-sm">
              {data.internalNote}
            </p>
          </Panel>
        )}
        <BlogSubmissionActions submission={data} send={send} />
      </RecordLayout>
    </div>
  );
}
