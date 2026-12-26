"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { TableSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Section } from "@/components/dashboard/Section";
import { useToast } from "@/hooks/use-toast";
import {
  BLOG_SUBMISSION_ENDPOINTS,
  MAX_OPEN_SUBMISSIONS,
  type ExpertBlogSubmissionsResponse,
} from "@/lib/blog-submissions/contract";
import { errorMessageFromBody } from "@/lib/fetch-helpers";

import { SubmissionCard } from "./SubmissionCard";
import { SubmissionForm } from "./SubmissionForm";

const QUERY_KEY = ["blog-submissions", "mine"] as const;

async function readMine(): Promise<ExpertBlogSubmissionsResponse> {
  const res = await fetch(BLOG_SUBMISSION_ENDPOINTS.mine);
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      errorMessageFromBody(body, "Your submissions could not load."),
    );
  }
  return body as ExpertBlogSubmissionsResponse;
}

/** "Write for the blog": the form, or why there is none, and the expert's submissions under it. */
export function BlogWorkspace() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [revising, setRevising] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [withdrawn, setWithdrawn] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: readMine,
  });

  // Sending, cancelling and withdrawing remove the pressed button, and focus with it.
  const focusTop = () => {
    top.current?.scrollIntoView({ block: "start" });
    top.current?.focus({ preventScroll: true });
  };
  const withdrawnIsGone =
    withdrawn !== null &&
    data !== undefined &&
    !data.submissions.some((entry) => entry.id === withdrawn);
  useEffect(() => {
    if (!withdrawnIsGone) return;
    // After the closing dialog has tried to give focus back to its button.
    const timer = setTimeout(focusTop);
    return () => clearTimeout(timer);
  }, [withdrawnIsGone]);

  const reload = () => queryClient.invalidateQueries({ queryKey: QUERY_KEY });

  if (isPending) return <TableSkeleton />;
  if (isError || !data) return <ErrorState onRetry={() => void refetch()} />;

  const revised = data.submissions.find(
    (entry) => entry.id === revising && entry.status === "CHANGES_REQUESTED",
  );

  const sent = async (message: string) => {
    toast({ title: message });
    setRevising(null);
    setFormKey((key) => key + 1);
    await reload();
    focusTop();
  };

  const withdraw = async (id: string) => {
    const res = await fetch(BLOG_SUBMISSION_ENDPOINTS.submission(id), {
      method: "DELETE",
    });
    if (!res.ok) {
      const body: unknown = await res.json().catch(() => null);
      await reload();
      throw new Error(
        errorMessageFromBody(body, "The article was not withdrawn."),
      );
    }
    toast({ title: "Article withdrawn" });
    setWithdrawn(id);
    await reload();
  };

  return (
    <div
      ref={top}
      role="region"
      aria-label="Write for the blog"
      tabIndex={-1}
      className="scroll-mt-20 space-y-6 outline-none"
    >
      {revised ? (
        <Section variant="card" title={`New version of "${revised.title}"`}>
          {revised.feedback && (
            <p className="mb-4 whitespace-pre-wrap break-words rounded-lg bg-muted/50 px-3 py-2 text-sm">
              {revised.feedback}
            </p>
          )}
          <SubmissionForm
            key={revised.id}
            submission={revised}
            pendingFiles={data.pendingFiles}
            onFilesChanged={reload}
            onSent={() => sent("New version sent")}
            onCancel={() => {
              setRevising(null);
              focusTop();
            }}
          />
        </Section>
      ) : (
        <Section variant="card" title="New article">
          {data.canSubmit ? (
            <SubmissionForm
              key={formKey}
              pendingFiles={data.pendingFiles}
              onFilesChanged={reload}
              onSent={() => sent("Article submitted")}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              {data.isApprovedExpert
                ? `You have ${MAX_OPEN_SUBMISSIONS} articles open already. You can send another once one of them is approved or declined, or after you withdraw one.`
                : "You can write for the blog once your expert profile is approved. Check its status under Settings, Verification."}
            </p>
          )}
        </Section>
      )}

      <Section title="Your submissions">
        {data.submissions.length === 0 ? (
          <EmptyState
            title="Nothing submitted yet"
            description="Articles you send appear here with their status."
          />
        ) : (
          <ul className="space-y-3">
            {data.submissions.map((submission) => (
              <SubmissionCard
                key={submission.id}
                submission={submission}
                onNewVersion={() => {
                  setRevising(submission.id);
                  focusTop();
                }}
                onWithdraw={() => withdraw(submission.id)}
              />
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
