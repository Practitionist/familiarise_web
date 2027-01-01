"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Choice } from "@/components/dashboard/form/fields";
import { More, Note, type MoreItem } from "@/components/dashboard/form/parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { StaffCaseResolution } from "@/components/support/resolution/StaffCaseResolution";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { bookingHref } from "@/lib/backoffice/booking-href";
import { forCase } from "@/lib/backoffice/payment-view-request";
import { caseStatus, ticketPriority } from "@/lib/labels/backoffice-labels";
import { buildEngineeringEscalationHref } from "@/lib/support/callback-info";
import type { CaseTopic } from "@/lib/support/case-topic";
import { savedRepliesFor } from "@/lib/support/saved-replies";
import {
  nearestDeadlineChip,
  type DeadlineKind,
  caseDeadlines,
} from "@/lib/support/sla-hint";
import { OperatorTime } from "@/lib/time/operator-time";
import type {
  ArticleLink,
  CaseWorkspace as CaseData,
} from "@/types/support-case";

import { AssignDialog } from "./CasePane";
import { CaseChatRow, SupportInChatPill } from "./CaseChatPanel";
import {
  CaseConversation,
  SETTLED_CASE,
  useCaseComposer,
  useCaseData,
} from "./CaseConversation";
import { CaseDetails } from "./CaseDetails";
import { ResolveCaseDialog } from "./ResolveCaseDialog";
import { useCaseMutations } from "./useCaseMutations";
import { useInboxList, useSplitView } from "./useInboxList";

const DEADLINE_WORDS: Record<DeadlineKind, string> = {
  reply: "Reply by",
  resolution: "Resolve by",
  decision: "Decide the removal by",
};

const PRIORITIES = ["URGENT", "HIGH", "MEDIUM", "LOW"] as const;
type Priority = (typeof PRIORITIES)[number];

/** Nothing is merged server-side, so the customer is only told where the conversation continues. */
export const duplicateMessage = (reference: string) =>
  `We'll continue in your other support request ${reference}, so everything stays in one place. This request is now closed.`;

export function DuplicateDialog({
  duplicates,
  target,
  onTargetChange,
  busy,
  onConfirm,
}: Readonly<{
  duplicates: { id: string; reference: string; title: string }[];
  target: string | null;
  onTargetChange: (id: string | null) => void;
  busy: boolean;
  onConfirm: (reference: string) => void;
}>) {
  const chosen = duplicates.find((d) => d.id === target);
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onTargetChange(null);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Mark as a duplicate?</AlertDialogTitle>
          <AlertDialogDescription>
            The customer gets the message below and this case closes. The other
            request keeps its own history.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <fieldset className="space-y-2 text-sm">
          <legend className="mb-1 text-xs text-muted-foreground">
            Continue in
          </legend>
          {duplicates.map((d) => (
            <label key={d.id} className="flex items-start gap-2">
              <input
                type="radio"
                name="duplicate-target"
                value={d.id}
                checked={d.id === target}
                onChange={() => onTargetChange(d.id)}
                className="mt-1"
              />
              <span>
                <span className="font-medium">{d.reference}</span> · {d.title}
              </span>
            </label>
          ))}
        </fieldset>
        {chosen && (
          <p className="rounded border border-border p-2 text-sm">
            {duplicateMessage(chosen.reference)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            disabled={busy || !chosen}
            onClick={() => {
              if (chosen) onConfirm(chosen.reference);
            }}
          >
            Send and close
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** The case's nearest deadline as a chip, and when it falls. */
function Deadline({ data }: Readonly<{ data: CaseData }>) {
  if (SETTLED_CASE.has(data.status))
    return <StatusBadge {...caseStatus(data.status)} />;
  const decisionMs = data.reviewDueAt
    ? new Date(data.reviewDueAt).getTime() - Date.now()
    : null;
  const chip = nearestDeadlineChip(data.sla, decisionMs);
  const times: Record<DeadlineKind, string | null> = {
    reply: data.ackDueAt,
    resolution: data.effectiveResolutionDueAt,
    decision: data.reviewDueAt,
  };
  // The chip counts down to the nearest one; the line beside it names the next.
  const later = caseDeadlines(data.sla, decisionMs)[1];
  const at = later ? times[later.kind] : null;
  return (
    <>
      {chip ? (
        <StatusBadge {...chip} />
      ) : (
        <StatusBadge {...caseStatus(data.status)} />
      )}
      {later && at && !data.sla?.paused && (
        <span>
          {DEADLINE_WORDS[later.kind]} <OperatorTime value={at} />
        </span>
      )}
    </>
  );
}

function PriorityDialog({
  current,
  busy,
  onClose,
  onSave,
}: Readonly<{
  current: Priority;
  busy: boolean;
  onClose: () => void;
  onSave: (priority: Priority) => void;
}>) {
  const [priority, setPriority] = useState<Priority>(current);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader className="text-left">
          <DialogTitle>Change priority</DialogTitle>
          <DialogDescription>
            It is {ticketPriority(current).label.toLowerCase()} now.
          </DialogDescription>
        </DialogHeader>
        <Choice
          legend="Priority"
          hideLegend
          value={priority}
          onChange={setPriority}
          options={PRIORITIES.map((p) => ({
            value: p,
            title: ticketPriority(p).label,
          }))}
        />
        <DialogFooter className="gap-2 sm:gap-0">
          <Button variant="outline" className="min-h-10" onClick={onClose}>
            Cancel
          </Button>
          <Button
            className="min-h-10"
            disabled={busy || priority === current}
            onClick={() => {
              onSave(priority);
              onClose();
            }}
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function holderText(assignee: CaseData["assignee"], viewerId: string): string {
  if (!assignee) return "Nobody has it";
  if (assignee.id === viewerId) return "With you";
  return `With ${assignee.name ?? "a teammate"}`;
}

/** The header menu's actions that this case and viewer allow. */
function moreItems(
  data: CaseData,
  {
    canEscalate,
    onPriority,
    onDuplicate,
    onClose,
  }: Readonly<{
    canEscalate: boolean;
    onPriority: () => void;
    onDuplicate: () => void;
    onClose: () => void;
  }>,
): MoreItem[] {
  const items: MoreItem[] = [
    { label: "Change priority", onSelect: onPriority },
  ];
  if (data.status !== "CLOSED") {
    if (data.duplicateOpenCases?.length)
      items.push({ label: "This is a duplicate", onSelect: onDuplicate });
    items.push({ label: "Close without solving", onSelect: onClose });
  }
  if (canEscalate)
    items.push({
      label: "Report a fault to engineering",
      title: "Opens a new issue with the case number",
      onSelect: () => {
        window.open(
          buildEngineeringEscalationHref({
            key: data.key,
            reference: data.reference,
          }),
          "_blank",
          "noopener,noreferrer",
        );
      },
    });
  return items;
}

function CaseNotLoaded({
  inboxHref,
  error,
  failed,
  onRetry,
}: Readonly<{
  inboxHref: string;
  error: unknown;
  failed: boolean;
  onRetry: () => void;
}>) {
  return (
    <>
      <PageHeader
        title="Support case"
        back={{ href: inboxHref, label: "Support" }}
      />
      {failed ? (
        <ErrorState
          title="This case could not be loaded"
          description={error instanceof Error ? error.message : undefined}
          onRetry={onRetry}
        />
      ) : (
        <PanelRowsSkeleton rows={5} />
      )}
    </>
  );
}

/**
 * One case's own page: read, reply, then act, with the facts at the side. Each
 * action is one line that says what is true now and opens one dialog.
 */
export function CaseWorkspace(
  props: Readonly<{
    caseKey: string;
    articles: Record<CaseTopic, ArticleLink[]>;
    helpArticles: ArticleLink[];
  }>,
) {
  // Mounted per case: nothing typed or open on one carries into another.
  return <Workspace key={props.caseKey} {...props} />;
}

function Workspace({
  caseKey,
  articles,
  helpArticles,
}: Readonly<{
  caseKey: string;
  articles: Record<CaseTopic, ArticleLink[]>;
  helpArticles: ArticleLink[];
}>) {
  const { viewerId, basePath, can } = useBackofficeCapability();
  const inbox = useInboxList();
  const { wide } = useSplitView();
  const query = useCaseData(caseKey);
  const data = query.data;
  const mutations = useCaseMutations(data);
  const { reply, setStatus, resolve, update } = mutations;
  const composer = useCaseComposer(caseKey, data, mutations);
  const [confirmClose, setConfirmClose] = useState(false);
  const [noteOnly, setNoteOnly] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [giving, setGiving] = useState(false);
  const [prioritising, setPrioritising] = useState(false);
  const [duplicateTarget, setDuplicateTarget] = useState<string | null>(null);

  // Solving can drop this case from its list, so the row after it is remembered.
  const at = inbox.rows.findIndex((row) => row.key === data?.key);
  const rowAfter = at >= 0 ? (inbox.rows[at + 1]?.key ?? null) : undefined;
  const [remembered, setRemembered] = useState<string | null>();
  useEffect(() => {
    if (rowAfter !== undefined) setRemembered(rowAfter);
  }, [rowAfter]);

  if (!data) {
    return (
      <CaseNotLoaded
        inboxHref={inbox.inboxHref}
        error={query.error}
        failed={query.isError}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const settled = SETTLED_CASE.has(data.status);
  const busy = setStatus.isPending || resolve.isPending || update.isPending;
  const duplicates = data.duplicateOpenCases ?? [];
  const markDuplicate = async (reference: string) => {
    try {
      await reply.mutateAsync({
        message: duplicateMessage(reference),
        note: false,
      });
    } catch {
      return;
    }
    // A failed close toasts from the mutation, so staff can retry it.
    setStatus.mutate("CLOSED");
  };

  // The next row of the list the operator came from; the inbox when this is its last.
  let nextKey = rowAfter === undefined ? remembered : rowAfter;
  if (nextKey === undefined)
    nextKey = inbox.rows.find((row) => row.key !== data.key)?.key ?? null;
  const nextHref = nextKey ? inbox.caseHref(nextKey) : inbox.inboxHref;

  const more = moreItems(data, {
    canEscalate: can("engineering.escalate"),
    onPriority: () => setPrioritising(true),
    onDuplicate: () => setDuplicateTarget(duplicates[0].id),
    onClose: () => setConfirmClose(true),
  });

  const booking = data.booking;
  return (
    <div>
      <PageHeader
        title={data.subject}
        back={{
          // A wide screen returns to the split view with this case still chosen.
          href: wide ? inbox.chosenHref(data.key) : inbox.inboxHref,
          label: "Support",
        }}
        meta={
          <>
            <Deadline data={data} />
            {data.reference && (
              <CopyId value={data.reference} label="case reference" />
            )}
            <span>
              {ticketPriority(data.priority ?? "MEDIUM").label} priority
            </span>
            <span>{holderText(data.assignee, viewerId)}</span>
            {data.person.callbackRequested && (
              <StatusBadge label="Wants a call" tone="critical" />
            )}
            {can("supportChat.read") && (
              <SupportInChatPill caseId={data.caseId} />
            )}
          </>
        }
        actions={
          // One row on a phone too: the menu stays a small button.
          <div className="flex items-center gap-2 [&>button:not([aria-label])]:flex-1 sm:[&>button:not([aria-label])]:flex-none">
            <Button
              variant="outline"
              className="min-h-10"
              disabled={busy}
              onClick={() => setGiving(true)}
            >
              Give to…
            </Button>
            <More items={more} />
            {settled ? (
              <Button
                className="min-h-10"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  setStatus.mutate(
                    data.status === "CLOSED" ? "OPEN" : "IN_PROGRESS",
                  )
                }
              >
                Open it again
              </Button>
            ) : (
              <Button
                className="min-h-10"
                disabled={busy}
                onClick={() => setDeciding(true)}
              >
                Decide and solve
              </Button>
            )}
          </div>
        }
      />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-6">
          {settled && (
            <Note
              tone="warning"
              action={
                <Link
                  href={nextHref}
                  className="inline-flex min-h-10 items-center gap-1 text-sm font-medium underline underline-offset-4"
                >
                  Next case
                </Link>
              }
            >
              This case is {data.status === "CLOSED" ? "closed" : "solved"}.
            </Note>
          )}
          <Panel
            title="Conversation"
            action={
              settled ? undefined : (
                <Link
                  href={nextHref}
                  className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  Skip
                  <ChevronRight className="h-4 w-4" aria-hidden />
                </Link>
              )
            }
          >
            <CaseConversation
              data={data}
              mode={composer.mode}
              onModeChange={composer.setMode}
              replyDraft={composer.replyDraft}
              onReplyDraftChange={composer.setReplyDraft}
              onReplySent={composer.replySent}
              sending={reply.isPending}
              onSend={(message, note) => reply.mutateAsync({ message, note })}
              replies={savedRepliesFor(data.topic)}
              suggested={articles[data.topic] ?? []}
              helpArticles={helpArticles}
              onInsert={composer.insert}
              onSelectReply={(macro) => void composer.selectReplyMacro(macro)}
            />
          </Panel>
          <Panel title="Put it right">
            <PanelRows>
              <StaffCaseResolution
                caseId={data.caseId}
                payment={data.payment}
                refunded={booking?.facts.refunded}
                personName={data.person.name}
                expertName={booking?.expertName}
                refundHref={
                  data.payment &&
                  can("refunds.manage") &&
                  data.payment.status === "SUCCEEDED"
                    ? forCase(
                        `${basePath}/payments/${data.payment.id}?refund=1`,
                        data.caseId,
                      )
                    : undefined
                }
                decideOpen={deciding}
                onDecideOpenChange={setDeciding}
                onSolveWithNote={
                  settled
                    ? undefined
                    : () => {
                        setDeciding(false);
                        setNoteOnly(true);
                      }
                }
              />
              {can("supportChat.read") && <CaseChatRow caseId={data.caseId} />}
            </PanelRows>
          </Panel>
        </div>
        <CaseDetails
          data={data}
          bookingLink={
            booking && can("appointments.manage")
              ? bookingHref(basePath, booking.appointmentId)
              : undefined
          }
        />
      </div>

      {giving && (
        <AssignDialog
          data={data}
          busy={busy}
          onClose={() => setGiving(false)}
          onAssign={(patch) => update.mutate(patch)}
        />
      )}
      {prioritising && (
        <PriorityDialog
          current={data.priority ?? "MEDIUM"}
          busy={busy}
          onClose={() => setPrioritising(false)}
          onSave={(priority) => update.mutate({ priority })}
        />
      )}
      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close without solving?</AlertDialogTitle>
            <AlertDialogDescription>
              The customer won&apos;t be able to reply on a closed case, and you
              can only add private notes until it is reopened.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep open</AlertDialogCancel>
            <Button
              disabled={busy}
              onClick={() => {
                setConfirmClose(false);
                setStatus.mutate("CLOSED");
              }}
            >
              Close case
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ResolveCaseDialog
        open={noteOnly}
        onOpenChange={setNoteOnly}
        busy={busy}
        onResolve={async (note) => {
          await resolve.mutateAsync(note);
          setNoteOnly(false);
        }}
      />
      <DuplicateDialog
        duplicates={duplicates}
        target={duplicateTarget}
        onTargetChange={setDuplicateTarget}
        busy={busy || reply.isPending}
        onConfirm={(reference) => {
          setDuplicateTarget(null);
          void markDuplicate(reference);
        }}
      />
    </div>
  );
}
