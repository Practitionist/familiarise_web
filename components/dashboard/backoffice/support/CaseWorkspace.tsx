"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { PanelRight, X } from "lucide-react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Breadcrumbs } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { bookingHref } from "@/lib/backoffice/booking-href";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";
import { caseStatus, ticketPriority } from "@/lib/labels/backoffice-labels";
import { paymentStatusBadge } from "@/lib/labels/session-labels";
import { parseCaseKey } from "@/lib/support/case-key";
import { CASE_TOPIC_LABEL, type CaseTopic } from "@/lib/support/case-topic";
import { throwSupportError } from "@/lib/support/error-copy";
import { savedRepliesFor } from "@/lib/support/saved-replies";
import {
  caseDeadlines,
  nearestDeadlineChip,
  type DeadlineKind,
} from "@/lib/support/sla-hint";
import { supportKeys } from "@/lib/support/support-keys";
import { OperatorTime } from "@/lib/time/operator-time";
import type {
  ArticleLink,
  CaseWorkspace as CaseData,
} from "@/types/support-case";
import { formatCurrencyAmount } from "@/utils/formatting";

import { CaseDetails } from "./CaseDetails";
import { SupportInChatPill } from "./CaseChatPanel";
import { CaseConversation, type ComposerMode } from "./CaseConversation";
import { ResolveCaseDialog } from "./ResolveCaseDialog";
import { useCaseMutations } from "./useCaseMutations";
import { useInboxList } from "./useInboxList";
import { useOperators } from "./useOperators";
import styles from "./support-layout.module.css";
import { cn } from "@/utils/tailwind";

const UNASSIGNED = "unassigned";
const SETTLED = new Set(["RESOLVED", "CLOSED"]);
const DETAILS_ID = "support-case-details";

const DEADLINE_WORDS: Record<DeadlineKind, string> = {
  reply: "Reply due",
  resolution: "Resolve by",
  decision: "Removal decision due",
};

const when = (iso: string | null) =>
  iso ? <OperatorTime value={iso} /> : null;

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

/**
 * One case: the header, the conversation on the left, and the Act and Context
 * column on the right. The column is always shown where it fits and is a panel
 * opened from the header where it does not.
 */
export function CaseWorkspace({
  caseKey,
  articles,
  helpArticles,
}: Readonly<{
  caseKey: string;
  articles: Record<CaseTopic, ArticleLink[]>;
  helpArticles: ArticleLink[];
}>) {
  const { viewerId, basePath, can } = useBackofficeCapability();
  const router = useRouter();
  const inbox = useInboxList();
  const [panelOpen, setPanelOpen] = useState(false);
  const panelToggle = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLElement | null>(null);
  // Esc closes the panel only from inside it: the conversation keeps its keys.
  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!panel.current?.contains(document.activeElement)) return;
      e.stopPropagation();
      setPanelOpen(false);
      panelToggle.current?.focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [panelOpen]);
  const caseId = parseCaseKey(caseKey)?.id ?? caseKey;
  const query = useQuery({
    queryKey: supportKeys.workspace(caseId),
    queryFn: async (): Promise<CaseData> => {
      const res = await fetch(`/api/staff/support-inbox/${caseKey}`);
      if (!res.ok) await throwSupportError(res, "support case load");
      return ((await res.json()) as { data: CaseData }).data;
    },
    // The customer replies from their side; nothing pushes that here.
    refetchIntervalInBackground: false,
    refetchInterval: (q) =>
      q.state.data && SETTLED.has(q.state.data.status) ? false : 30_000,
  });
  const data = query.data;
  const { reply, setStatus, resolve, update } = useCaseMutations(data);
  const operators = useOperators(!!data?.caseId);

  const [mode, setMode] = useState<ComposerMode>("reply");
  const [replyDraft, setReplyDraft] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  // Where a resolve goes once its note is sent: the next case, or nowhere.
  const [resolving, setResolving] = useState<"next" | "stay" | null>(null);
  const [duplicateTarget, setDuplicateTarget] = useState<string | null>(null);
  // Set while a case assigned to someone else waits for the optional handover note.
  const [reassign, setReassign] = useState<{ to: string | null } | null>(null);
  const [reassignNote, setReassignNote] = useState("");
  useEffect(() => {
    setMode("reply");
    setReplyDraft("");
    setConfirmClose(false);
    setResolving(null);
    setDuplicateTarget(null);
    setReassign(null);
    setReassignNote("");
    setPanelOpen(false);
  }, [caseKey]);

  if (query.isError && !data) {
    return (
      <ErrorState
        title="This case could not be loaded"
        description={
          query.error instanceof Error ? query.error.message : undefined
        }
        onRetry={() => void query.refetch()}
      />
    );
  }
  if (!data) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }

  const settled = SETTLED.has(data.status);
  const decisionMs = data.reviewDueAt
    ? new Date(data.reviewDueAt).getTime() - Date.now()
    : null;
  const deadline = nearestDeadlineChip(data.sla, decisionMs);
  const deadlineTimes: Record<DeadlineKind, string | null> = {
    reply: data.ackDueAt,
    resolution: data.effectiveResolutionDueAt,
    decision: data.reviewDueAt,
  };
  const deadlines = caseDeadlines(data.sla, decisionMs).flatMap((d) => {
    const at = deadlineTimes[d.kind];
    return at ? [{ kind: d.kind, at }] : [];
  });
  const insert = (text: string) => {
    setMode("reply");
    setReplyDraft((d) => (d.trim() ? `${d.trimEnd()}\n\n${text}` : text));
  };
  const selectReplyMacro = async (macro: {
    body: string;
    thenStatus?: "RESOLVED";
  }) => {
    if (!macro.thenStatus) {
      insert(macro.body);
      return;
    }
    // On an open case the reply is the resolution note, one write; on a resolved one it answers as a reply.
    try {
      if (data.status === "RESOLVED")
        await reply.mutateAsync({ message: macro.body, note: false });
      else await resolve.mutateAsync(macro.body);
    } catch {
      insert(macro.body);
    }
  };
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
  const busy = setStatus.isPending || resolve.isPending || update.isPending;
  const assignee = data.assignee?.id ?? UNASSIGNED;
  const pickable = [
    ...(operators.data ?? []),
    ...(data.assignee &&
    !operators.data?.some((o) => o.id === data.assignee?.id)
      ? [data.assignee]
      : []),
  ];
  const duplicates = data.duplicateOpenCases ?? [];
  // A case someone else holds asks for a note first; any other change is made at once.
  const assign = (to: string | null) => {
    if (data.assignee && data.assignee.id !== viewerId) {
      setReassignNote("");
      setReassign({ to });
      return;
    }
    update.mutate({ assignedToId: to });
  };

  // The next row of the list the operator came from; the inbox when this is its last.
  const at = inbox.rows.findIndex((row) => row.key === data.key);
  const nextRow =
    at >= 0
      ? inbox.rows[at + 1]
      : inbox.rows.find((row) => row.key !== data.key);
  const nextHref = nextRow ? inbox.caseHref(nextRow.key) : inbox.inboxHref;

  const links: { label: string; href: string }[] = [];
  if (data.booking && can("appointments.manage")) {
    links.push({
      label: "Open booking",
      href: bookingHref(basePath, data.booking.appointmentId),
    });
  }
  if (data.payment) {
    links.push({
      label: "Open payment",
      href: `${basePath}/payments/${data.payment.id}`,
    });
  }
  if (can("users.read")) {
    links.push({
      label: "Open User 360",
      href: `${basePath}/users/${data.person.id}`,
    });
  }

  return (
    <div className={cn(styles.workspace, "space-y-3")}>
      <Breadcrumbs
        crumbs={recordCrumbs(
          "supportCase",
          basePath,
          data.reference ?? data.subject,
          inbox.inboxHref,
        )}
      />
      <header className="space-y-2 rounded-lg border border-border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="min-w-0 break-words text-base font-semibold text-foreground">
              {data.subject}
            </h2>
            {data.reference && (
              <CopyId value={data.reference} label="case reference" />
            )}
            <span className="min-w-0 break-words text-xs text-muted-foreground">
              {CASE_TOPIC_LABEL[data.topic]}
              {data.createdAt && <> · {when(data.createdAt)}</>}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {links.map((l) => (
              <Button
                key={l.label}
                size="sm"
                variant="ghost"
                className="h-8"
                asChild
              >
                <Link href={l.href}>{l.label}</Link>
              </Button>
            ))}
            {!settled && (
              <Button
                size="sm"
                className="h-8"
                disabled={busy}
                onClick={() => setResolving("next")}
              >
                Resolve and next
              </Button>
            )}
            <Button size="sm" variant="outline" className="h-8" asChild>
              <Link href={nextHref}>Skip</Link>
            </Button>
            {data.status !== "CLOSED" && (
              <Button
                size="sm"
                variant="outline"
                className="h-8"
                disabled={busy}
                onClick={() => setConfirmClose(true)}
              >
                Close
              </Button>
            )}
            {settled && (
              <Button
                size="sm"
                variant="ghost"
                className="h-8"
                disabled={busy}
                onClick={() =>
                  setStatus.mutate(
                    data.status === "CLOSED" ? "OPEN" : "IN_PROGRESS",
                  )
                }
              >
                Reopen
              </Button>
            )}
            <Button
              ref={panelToggle}
              size="sm"
              variant={panelOpen ? "secondary" : "outline"}
              className={cn(styles.detailsToggle, "h-8")}
              aria-expanded={panelOpen}
              aria-controls={DETAILS_ID}
              onClick={() => setPanelOpen(!panelOpen)}
            >
              <PanelRight className="mr-1.5 h-3.5 w-3.5" aria-hidden />
              Act
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 break-words text-xs text-muted-foreground [&>span]:min-w-0">
          <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium text-foreground">
              {data.person.name ?? "Unknown user"}
            </span>
            {data.person.email && (
              <CopyId value={data.person.email} label="email" />
            )}
            {data.person.callbackRequested && (
              <StatusBadge label="Callback" tone="critical" size="sm" />
            )}
          </span>
          {data.booking && (
            <span>
              <span className="font-medium text-foreground">
                {data.booking.title}
              </span>
              {data.booking.firstStartsAt && (
                <> · {when(data.booking.firstStartsAt)}</>
              )}
            </span>
          )}
          {data.payment && (
            <span className="inline-flex items-center gap-1.5">
              <span className="font-medium text-foreground">
                {formatCurrencyAmount(
                  data.payment.amountPaise,
                  data.payment.currency,
                )}
              </span>
              <StatusBadge
                {...paymentStatusBadge(data.payment.status)}
                size="sm"
              />
            </span>
          )}
          {can("supportChat.read") && (
            <SupportInChatPill caseId={data.caseId} />
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <StatusBadge {...caseStatus(data.status)} />
          {deadline && (
            <TooltipProvider delayDuration={150}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <StatusBadge {...deadline} variant="dot" />
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  <ul className="space-y-0.5">
                    {deadlines.map((d) => (
                      <li key={d.kind}>
                        {DEADLINE_WORDS[d.kind]} {when(d.at)}
                      </li>
                    ))}
                  </ul>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <Select
            value={data.priority ?? "MEDIUM"}
            disabled={busy}
            onValueChange={(priority) => update.mutate({ priority })}
          >
            <SelectTrigger
              className="h-8 w-auto min-w-[8rem] text-xs"
              aria-label="Priority"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["URGENT", "HIGH", "MEDIUM", "LOW"].map((p) => (
                <SelectItem key={p} value={p}>
                  {ticketPriority(p).label} priority
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Popover
            open={reassign !== null}
            onOpenChange={(open) => {
              if (!open) setReassign(null);
            }}
          >
            <PopoverAnchor asChild>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={assignee}
                  disabled={busy}
                  onValueChange={(id) => assign(id === UNASSIGNED ? null : id)}
                >
                  <SelectTrigger
                    className="h-8 w-auto min-w-[10rem] text-xs"
                    aria-label="Assignee"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={UNASSIGNED}>Unassigned</SelectItem>
                    {pickable.map((o) => (
                      <SelectItem key={o.id} value={o.id}>
                        {o.id === viewerId ? "You" : (o.name ?? "Operator")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {data.assignee?.id !== viewerId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-8"
                    disabled={busy}
                    onClick={() => assign(viewerId)}
                  >
                    Assign to me
                  </Button>
                )}
              </div>
            </PopoverAnchor>
            <PopoverContent className="p-3">
              <form
                className="space-y-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!reassign) return;
                  update.mutate({
                    assignedToId: reassign.to,
                    note: reassignNote.trim() || undefined,
                  });
                  setReassign(null);
                }}
              >
                <Label htmlFor="reassign-note" className="text-xs">
                  Note for {data.assignee?.name ?? "the current assignee"}{" "}
                  (optional)
                </Label>
                <Input
                  id="reassign-note"
                  value={reassignNote}
                  onChange={(e) => setReassignNote(e.target.value)}
                  className="h-8 text-xs"
                />
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8"
                    onClick={() => setReassign(null)}
                  >
                    Cancel
                  </Button>
                  <Button size="sm" className="h-8" disabled={busy}>
                    Reassign
                  </Button>
                </div>
              </form>
            </PopoverContent>
          </Popover>
        </div>
        {duplicates.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs">
            <span className="text-foreground">
              Also open:{" "}
              {duplicates.map((d, i) => (
                <span key={d.id}>
                  {i > 0 && ", "}
                  <Link
                    href={`${basePath}/support/c_${d.id}`}
                    className="font-medium underline underline-offset-4"
                  >
                    {d.reference}
                  </Link>
                </span>
              ))}
            </span>
            {data.status !== "CLOSED" && (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                disabled={busy || reply.isPending}
                onClick={() => setDuplicateTarget(duplicates[0].id)}
              >
                Mark duplicate
              </Button>
            )}
          </div>
        )}
      </header>
      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Close this case?</AlertDialogTitle>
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
        // A note typed for one case never carries into another.
        key={data.caseId}
        open={resolving !== null}
        onOpenChange={(open) => {
          if (!open) setResolving(null);
        }}
        busy={busy}
        onResolve={async (note) => {
          const then = resolving;
          await resolve.mutateAsync(note);
          setResolving(null);
          if (then === "next") router.push(nextHref);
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

      <div className="relative flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <CaseConversation
            data={data}
            mode={mode}
            onModeChange={setMode}
            replyDraft={replyDraft}
            onReplyDraftChange={setReplyDraft}
            sending={reply.isPending}
            onSend={(message, note) => reply.mutateAsync({ message, note })}
            replies={savedRepliesFor(data.topic)}
            suggested={articles[data.topic] ?? []}
            helpArticles={helpArticles}
            onInsert={insert}
            onSelectReply={(macro) => void selectReplyMacro(macro)}
          />
        </div>
        <aside
          id={DETAILS_ID}
          aria-label="Act and context"
          data-open={panelOpen}
          ref={panel}
          className={cn(
            styles.detailsPanel,
            "rounded-lg border border-border bg-card p-4 shadow-xl",
          )}
        >
          <Button
            size="icon"
            variant="ghost"
            className={cn(styles.detailsClose, "float-right h-8 w-8")}
            aria-label="Close this panel"
            onClick={() => {
              setPanelOpen(false);
              panelToggle.current?.focus();
            }}
          >
            <X className="h-4 w-4" aria-hidden />
          </Button>
          <CaseDetails
            data={data}
            resolving={busy}
            onResolve={() => setResolving("stay")}
          />
        </aside>
      </div>
    </div>
  );
}
