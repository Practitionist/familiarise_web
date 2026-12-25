"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Button } from "@/components/ui/button";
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

/** A form's panel: a named region that takes focus when it opens. */
function FormPanel({
  title,
  region,
  hidden,
  onClose,
  children,
}: Readonly<{
  title: string;
  region: RefObject<HTMLDivElement | null>;
  hidden?: boolean;
  onClose: () => void;
  children: ReactNode;
}>) {
  return (
    <div
      ref={region}
      role="region"
      aria-label={title}
      tabIndex={-1}
      hidden={hidden}
      className="scroll-mt-20 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Panel
        title={title}
        padded
        action={
          <Button variant="ghost" className="min-h-10" onClick={onClose}>
            Close
          </Button>
        }
      >
        {children}
      </Panel>
    </div>
  );
}

/**
 * "Write for the blog": the expert's articles, and the form for a new one or
 * for a new version, opened on request.
 */
export function BlogWorkspace({
  startOpen = false,
  focusArticle,
}: Readonly<{
  /** Open the new article form at once, for a "New article" link. */
  startOpen?: boolean;
  /** The article a link names; it is scrolled to and focused. */
  focusArticle?: string;
}>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [revising, setRevising] = useState<string | null>(null);
  const [writing, setWriting] = useState(startOpen);
  // Once opened, the new article form stays mounted so closing keeps the draft.
  const [drafted, setDrafted] = useState(startOpen);
  const [formKey, setFormKey] = useState(0);
  const [withdrawn, setWithdrawn] = useState<string | null>(null);
  const [opened, setOpened] = useState(0);
  const top = useRef<HTMLDivElement>(null);
  const newForm = useRef<HTMLDivElement>(null);
  const versionForm = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { data, isPending, isError, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: readMine,
  });

  // Sending and withdrawing remove the pressed button, and focus with it.
  const focusTop = () => {
    top.current?.scrollIntoView({ block: "start" });
    top.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!opened) return;
    const form = versionForm.current ?? newForm.current;
    form?.scrollIntoView({ block: "start" });
    form?.focus({ preventScroll: true });
  }, [opened]);

  const loaded = data !== undefined;
  useEffect(() => {
    if (!loaded || !focusArticle) return;
    const row = document.getElementById(`article-${focusArticle}`);
    row?.scrollIntoView({ block: "center" });
    row?.focus({ preventScroll: true });
  }, [loaded, focusArticle]);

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

  const open = (revision: string | null) => {
    opener.current = document.activeElement as HTMLElement | null;
    setRevising(revision);
    if (revision === null) {
      setWriting(true);
      setDrafted(true);
    }
    setOpened((n) => n + 1);
  };
  const close = () => {
    if (revising) setRevising(null);
    else setWriting(false);
    opener.current?.focus();
  };

  const revised = data?.submissions.find(
    (entry) => entry.id === revising && entry.status === "CHANGES_REQUESTED",
  );

  const sent = async (message: string) => {
    toast({ title: message });
    setRevising(null);
    setWriting(false);
    setDrafted(false);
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
      className="scroll-mt-20 outline-none"
    >
      <DashboardHeader
        title="Write for the blog"
        description="Our team reads every article, then asks for changes, approves or declines it, and tells you. We edit and publish approved articles."
        actions={
          data?.canSubmit ? (
            <Button className="min-h-10" onClick={() => open(null)}>
              <Plus className="h-4 w-4" aria-hidden />
              New article
            </Button>
          ) : undefined
        }
      />

      {isPending && <PanelRowsSkeleton />}
      {!isPending && (isError || !data) && (
        <ErrorState onRetry={() => void refetch()} />
      )}
      {data && (
        <div className="space-y-6">
          {revised && (
            <FormPanel
              title={`New version of "${revised.title}"`}
              region={versionForm}
              onClose={close}
            >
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
                onCancel={close}
              />
            </FormPanel>
          )}
          {data.canSubmit && drafted && (
            <FormPanel
              title="New article"
              region={newForm}
              hidden={!writing || Boolean(revised)}
              onClose={close}
            >
              <SubmissionForm
                key={formKey}
                pendingFiles={data.pendingFiles}
                onFilesChanged={reload}
                onSent={() => sent("Article submitted")}
              />
            </FormPanel>
          )}
          {!data.canSubmit && !revised && (
            <Panel padded>
              <p className="text-sm text-muted-foreground">
                {data.isApprovedExpert
                  ? `You have ${MAX_OPEN_SUBMISSIONS} articles open already. You can send another once one of them is approved or declined, or after you withdraw one.`
                  : "You can write for the blog once your expert profile is approved. Check its status under Settings, Verification."}
              </p>
            </Panel>
          )}

          <Panel title="Your articles" count={data.submissions.length || null}>
            {data.submissions.length === 0 ? (
              <EmptyState
                title="Nothing submitted yet"
                description="Articles you send appear here with their status."
              />
            ) : (
              <PanelRows>
                {data.submissions.map((submission) => (
                  <SubmissionCard
                    key={submission.id}
                    submission={submission}
                    onNewVersion={() => open(submission.id)}
                    onWithdraw={() => withdraw(submission.id)}
                  />
                ))}
              </PanelRows>
            )}
          </Panel>
        </div>
      )}
    </div>
  );
}
