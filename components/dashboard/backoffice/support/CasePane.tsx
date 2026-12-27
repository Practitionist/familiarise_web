"use client";

import Link from "next/link";
import { useState } from "react";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { CASE_TOPIC_LABEL, type CaseTopic } from "@/lib/support/case-topic";
import { savedRepliesFor } from "@/lib/support/saved-replies";
import type { ArticleLink, CaseWorkspace } from "@/types/support-case";
import { CaseConversation } from "./CaseConversation";
import { useCaseComposer, useCaseData } from "./CaseConversation";
import { useCaseMutations } from "./useCaseMutations";
import { useInboxList } from "./useInboxList";
import { SelectField } from "@/components/dashboard/form/fields";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useOperators } from "./useOperators";

/**
 * The chosen case beside the list: read it, reply, take it or give it on. The
 * case's own page holds every other action. Mounted per case.
 */
export function CasePane({
  caseKey,
  articles,
  helpArticles,
}: Readonly<{
  caseKey: string;
  articles: Record<CaseTopic, ArticleLink[]>;
  helpArticles: ArticleLink[];
}>) {
  const { viewerId } = useBackofficeCapability();
  const { caseHref } = useInboxList();
  const query = useCaseData(caseKey);
  const data = query.data;
  const mutations = useCaseMutations(data);
  const composer = useCaseComposer(caseKey, data, mutations);
  const [giving, setGiving] = useState(false);

  if (query.isError && !data) {
    return (
      <ErrorState
        title="This case could not be loaded"
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (!data) {
    return (
      <output aria-busy="true" className="block space-y-3 p-5">
        <span className="sr-only">Loading the case…</span>
        <Skeleton className="h-6 w-1/2" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-28 w-full" />
      </output>
    );
  }
  const busy = mutations.update.isPending;
  return (
    <section
      aria-label={`Conversation with ${data.person.name ?? "the customer"}`}
      className="flex h-full min-h-0 flex-col"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-3">
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="break-words text-base font-semibold">
            {data.subject}
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {[
              data.person.name ?? "Unknown user",
              CASE_TOPIC_LABEL[data.topic],
              data.reference,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
        <div className="flex gap-2">
          {data.assignee?.id === viewerId ? (
            <Button
              variant="outline"
              className="min-h-10"
              disabled={busy}
              onClick={() => setGiving(true)}
            >
              Give to…
            </Button>
          ) : (
            <Button
              variant="outline"
              className="min-h-10"
              disabled={busy}
              // A case someone else holds asks for a note first.
              onClick={() => {
                if (data.assignee) setGiving(true);
                else mutations.update.mutate({ assignedToId: viewerId });
              }}
            >
              Take it
            </Button>
          )}
          <Button asChild className="min-h-10">
            <Link href={caseHref(data.key)}>Open case</Link>
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <CaseConversation
          fill
          data={data}
          mode={composer.mode}
          onModeChange={composer.setMode}
          replyDraft={composer.replyDraft}
          onReplyDraftChange={composer.setReplyDraft}
          onReplySent={composer.replySent}
          sending={mutations.reply.isPending}
          onSend={(message, note) =>
            mutations.reply.mutateAsync({ message, note })
          }
          replies={savedRepliesFor(data.topic)}
          suggested={articles[data.topic] ?? []}
          helpArticles={helpArticles}
          onInsert={composer.insert}
          onSelectReply={(macro) => void composer.selectReplyMacro(macro)}
        />
      </div>
      {giving && (
        <AssignDialog
          data={data}
          busy={busy}
          onClose={() => setGiving(false)}
          onAssign={(patch) => mutations.update.mutate(patch)}
        />
      )}
    </section>
  );
}

const NOBODY = "unassigned";

/** Gives a case to a teammate, with a note when it is taken from someone else. */
export function AssignDialog({
  data,
  busy,
  onClose,
  onAssign,
}: Readonly<{
  data: CaseWorkspace;
  busy: boolean;
  onClose: () => void;
  onAssign: (patch: { assignedToId: string | null; note?: string }) => void;
}>) {
  const { viewerId } = useBackofficeCapability();
  const operators = useOperators();
  const [to, setTo] = useState(data.assignee?.id ?? NOBODY);
  const [note, setNote] = useState("");
  const holder =
    data.assignee && data.assignee.id !== viewerId ? data.assignee : null;
  const people = [
    ...(operators.data ?? []),
    ...(data.assignee &&
    !operators.data?.some((o) => o.id === data.assignee?.id)
      ? [data.assignee]
      : []),
  ];
  const unchanged = to === (data.assignee?.id ?? NOBODY);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader className="text-left">
          <DialogTitle>Give this case to a teammate</DialogTitle>
          <DialogDescription>
            {holder
              ? `${holder.name ?? "A teammate"} has it now.`
              : "Whoever has it is shown on the list."}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            onAssign({
              assignedToId: to === NOBODY ? null : to,
              ...(holder && note.trim() ? { note: note.trim() } : {}),
            });
            onClose();
          }}
        >
          <SelectField
            label="Who"
            value={to}
            onChange={setTo}
            options={[
              { value: NOBODY, label: "Nobody" },
              ...people.map((o) => ({
                value: o.id,
                label: o.id === viewerId ? "You" : (o.name ?? "Operator"),
              })),
            ]}
          />
          {holder && (
            <div className="space-y-1.5">
              <Label htmlFor="reassign-note">
                <span>Note for {holder.name ?? "them"} (optional)</span>
              </Label>
              <Textarea
                id="reassign-note"
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          )}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              className="min-h-10"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button className="min-h-10" disabled={busy || unchanged}>
              Give it
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
