"use client";

import Image from "next/image";
import Link from "next/link";
import { MoreHorizontal, Timer, User } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { useHoldCountdown } from "@/hooks/useHoldCountdown";
import { useRerenderAfter } from "@/hooks/useRerenderAfter";
import { useIsDesktop } from "@/hooks/use-media-query";
import {
  deriveBookingPresentation,
  toneBadge,
  type BookingPresentation,
} from "@/lib/dashboard/money-state";
import {
  tentativeAtomsOf,
  toStampDate,
  type InboxRowInput,
} from "@/lib/dashboard/requests-inbox-state";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import { useState } from "react";

import {
  CHECKOUT_HOLD_BADGE,
  CHECKOUT_HOLD_LINE,
  KIND_LABEL,
  NEXT_CYCLE_BADGE,
  REQUESTED_TIME_PASSED,
} from "./labels";
import {
  openProposal,
  proposalLine,
  requestFacts,
  type RequestFact,
} from "./request-facts";

/** What one row can do; the inbox owns the handlers. */
export type RowAction =
  | { kind: "approve"; mode: "requested" | "allocate" }
  | { kind: "decline" }
  | { kind: "remind" }
  | { kind: "withdraw" }
  | { kind: "allocate-next" }
  | { kind: "propose-times" }
  | { kind: "accept-proposal" }
  | { kind: "place-new-time" }
  | { kind: "keep-original" }
  | { kind: "withdraw-proposal" };

export interface RowActions {
  primary: RowAction | null;
  secondary: RowAction[];
}

const ACTION_LABEL: Record<RowAction["kind"], string> = {
  approve: "Approve",
  decline: "Decline",
  remind: "Remind",
  withdraw: "Withdraw approval",
  "allocate-next": "Set times",
  "propose-times": "Propose new times",
  "accept-proposal": "Accept new times",
  "place-new-time": "Set times",
  "keep-original": "Keep the original time",
  "withdraw-proposal": "Withdraw my request",
};

/**
 * The learner proposed these times, so approving is ANSWERING the
 * proposal through respond: open, learner-initiated, naming times.
 */
export function answerableProposal(row: InboxRowInput) {
  const p = row.proposal;
  if (
    p?.status !== "PENDING_REVIEW" ||
    p.initiatorRole !== "LEARNER" ||
    !row.appointmentId ||
    p.proposedTimes.length === 0
  ) {
    return null;
  }
  return p;
}

/**
 * Dialog-free approval: the learner named times that fully cover what the
 * plan needs, nothing is mid-reschedule, and no proposal is open. Only these
 * rows may be batch-approved (#1775).
 */
export function isDialogFreeApproval(row: InboxRowInput): boolean {
  return (
    (row.kind === "consultation" || row.kind === "mentorship") &&
    row.bookingSource === "REQUEST_SUBMITTED" &&
    // Only a request still awaiting the expert's answer; an approved one awaits payment.
    row.presentation.request?.status === "PENDING" &&
    !row.requestedStartPassed &&
    row.rescheduledSlotCount === 0 &&
    row.proposal === null &&
    row.requiredSlots !== null &&
    row.tentativeSlotCount > 0 &&
    tentativeAtomsOf(row.slots) >= row.requiredSlots
  );
}

const isDestructive = (action: RowAction) =>
  action.kind === "decline" || action.kind === "withdraw";

/**
 * A booking being moved is answered, never declined: the client's proposal is
 * accepted (or placed, when any time works) or turned down to keep the original
 * time; the expert's own request, with times or without, is only withdrawn
 * (the server never lets the expert place over it); released sessions with no
 * request left need a new time.
 */
function movingActions(row: InboxRowInput): RowActions | null {
  const proposal = openProposal(row);
  if (proposal?.initiatorRole === "EXPERT") {
    return { primary: null, secondary: [{ kind: "withdraw-proposal" }] };
  }
  if (proposal) {
    return {
      primary:
        proposal.proposedTimes.length > 0
          ? { kind: "accept-proposal" }
          : { kind: "place-new-time" },
      secondary: [{ kind: "keep-original" }],
    };
  }
  if (row.rescheduledSlotCount > 0) {
    return { primary: { kind: "place-new-time" }, secondary: [] };
  }
  return null;
}

/** ONE primary action per row, mirroring the detail page's needs-you CTA. */
export function rowActions(
  row: InboxRowInput,
  presentation: Pick<BookingPresentation, "bookingState" | "nextAction">,
  now: Date = new Date(),
): RowActions {
  const { bookingState, nextAction } = presentation;
  // The buyer is paying right now; nothing here may race them.
  if (row.checkoutHold) return { primary: null, secondary: [] };
  if (row.kind !== "trial" && row.kind !== "next-cycle") {
    const moving = movingActions(row);
    if (moving) return moving;
  }
  if (row.kind === "next-cycle" || nextAction.kind === "ALLOCATE") {
    return { primary: { kind: "allocate-next" }, secondary: [] };
  }
  // A trial never waits on the expert; a paid one awaiting payment shows its countdown only.
  if (row.kind === "trial") return { primary: null, secondary: [] };
  if (
    nextAction.kind === "APPROVE_OR_DECLINE" &&
    row.requestedStartPassed &&
    answerableProposal(row) === null
  ) {
    return {
      primary: { kind: "propose-times" },
      secondary: [{ kind: "decline" }],
    };
  }
  if (nextAction.kind === "APPROVE_OR_DECLINE") {
    const requested =
      answerableProposal(row) !== null || isDialogFreeApproval(row);
    return {
      primary: {
        kind: "approve",
        mode:
          requested && row.requiredSlots !== null ? "requested" : "allocate",
      },
      secondary: [{ kind: "decline" }],
    };
  }
  // The awaiting-payment row derives remind / withdraw from the state too.
  const kind: string = nextAction.kind;
  if (
    kind === "REMIND_OR_WITHDRAW" ||
    bookingState.state === "AWAITING_PAYMENT"
  ) {
    return {
      primary:
        row.reminderExpiresAt && toStampDate(row.reminderExpiresAt) > now
          ? { kind: "remind" }
          : null,
      secondary: [{ kind: "withdraw" }],
    };
  }
  return { primary: null, secondary: [] };
}

/** "2d left" / "18h 40m left" / "5m left" / "Past due". */
function countdownText(minutesLeft: number, isExpired: boolean): string {
  if (isExpired) return "Past due";
  const h = Math.floor(minutesLeft / 60);
  const m = minutesLeft % 60;
  if (h >= 48) return `${Math.floor(h / 24)}d left`;
  if (h > 0) return `${h}h ${m}m left`;
  return `${Math.max(m, 1)}m left`;
}

/** The row's clock as a chip; "Past due" once it has passed. */
function Countdown({ deadline }: Readonly<{ deadline: Date }>) {
  const { minutesLeft, isExpired } = useHoldCountdown(deadline);
  const text = countdownText(minutesLeft, isExpired);
  return (
    // #1527 QA — the server and the hydrating browser read the clock seconds
    // apart, so the minute can differ (#418); the interval corrects it.
    <span
      suppressHydrationWarning
      className={cn(
        "inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium tabular-nums",
        isExpired
          ? "text-red-700 dark:text-red-400"
          : "text-amber-800 dark:text-amber-300",
      )}
    >
      <Timer className="h-3.5 w-3.5" aria-hidden />
      {text}
    </span>
  );
}

function KindPill({ children }: Readonly<{ children: string }>) {
  return (
    <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
      {children}
    </span>
  );
}

function Fact({
  fact,
  money = false,
}: Readonly<{ fact: RequestFact; money?: boolean }>) {
  return (
    <div className="min-w-0 max-w-md">
      <dt className="text-xs text-muted-foreground">{fact.label}</dt>
      <dd
        className="mt-0.5 break-words text-sm font-semibold tabular-nums text-foreground"
        data-money-line={money || undefined}
      >
        {fact.value}
      </dd>
      {fact.hint && (
        <dd className="text-xs text-muted-foreground">{fact.hint}</dd>
      )}
    </div>
  );
}

export interface InboxRowProps {
  row: InboxRowInput;
  viewer: ViewerZone;
  selectable: boolean;
  selected: boolean;
  busy: boolean;
  /** "Remind sent · next in N h" after a reminder went out. */
  note?: string | null;
  /** The clock the words are derived at; a pin passes a fixed one. */
  now?: Date;
  /** `?focus=<id>` — the row a breadcrumb or link pointed at. */
  focused?: boolean;
  onSelect: (checked: boolean) => void;
  onAction: (action: RowAction) => void;
}

/** 44 px targets on the phone (WCAG 2.5.5), compact from sm. */
const TOUCH = "min-h-11 sm:min-h-8";

export function InboxRow({
  row,
  viewer,
  selectable,
  selected,
  busy,
  note,
  now,
  focused = false,
  onSelect,
  onAction,
}: Readonly<InboxRowProps>) {
  const presentation = deriveBookingPresentation(row.presentation, "EXPERT", {
    now,
    viewerZone: viewer.zone,
  });
  const { bookingState } = presentation;
  const { facts, money } = requestFacts(row, presentation, viewer);
  useRerenderAfter(row.reminderExpiresAt);
  const actions = rowActions(row, presentation, now);
  const badge = row.checkoutHold
    ? CHECKOUT_HOLD_BADGE
    : row.kind === "next-cycle"
      ? NEXT_CYCLE_BADGE
      : toneBadge(bookingState.tone, bookingState.label);
  const deadline = row.deadline ? toStampDate(row.deadline) : null;
  const showCountdown =
    deadline !== null && row.kind !== "next-cycle" && !row.requestedStartPassed;
  const isDesktop = useIsDesktop();
  const [sheetOpen, setSheetOpen] = useState(false);

  // Approving a request with no agreed time means setting one.
  const labelFor = (action: RowAction): string =>
    action.kind === "approve" && action.mode === "allocate"
      ? "Set times"
      : ACTION_LABEL[action.kind];

  const linkFor = (action: RowAction): string | null => {
    if (
      action.kind === "allocate-next" ||
      action.kind === "propose-times" ||
      action.kind === "place-new-time"
    ) {
      return row.hrefs.allocate;
    }
    if (action.kind === "approve" && action.mode === "allocate") {
      return row.hrefs.allocate;
    }
    return null;
  };

  const renderAction = (
    action: RowAction,
    variant: "default" | "outline" | "ghost",
  ) => {
    const href = linkFor(action);
    const className = cn(
      TOUCH,
      isDestructive(action) &&
        variant === "ghost" &&
        "text-destructive hover:bg-destructive/10 hover:text-destructive",
    );
    if (href) {
      return (
        <Button asChild size="sm" variant={variant} className={className}>
          <Link href={href}>{labelFor(action)}</Link>
        </Button>
      );
    }
    return (
      <Button
        size="sm"
        variant={variant}
        className={className}
        disabled={busy}
        onClick={() => {
          setSheetOpen(false);
          onAction(action);
        }}
      >
        {labelFor(action)}
      </Button>
    );
  };

  const moreButton = (onClick?: () => void) => (
    <Button
      variant="ghost"
      size="sm"
      className={TOUCH}
      aria-label={`More actions for ${row.requester.name}`}
      disabled={busy}
      onClick={onClick}
    >
      <MoreHorizontal className="h-4 w-4" aria-hidden />
    </Button>
  );
  const desktopMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{moreButton()}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {actions.secondary.map((action) => (
          <DropdownMenuItem
            key={action.kind}
            className={cn(
              isDestructive(action) &&
                "text-destructive focus:text-destructive",
            )}
            onSelect={() => onAction(action)}
          >
            {ACTION_LABEL[action.kind]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  // Below sm the secondary actions live in a bottom sheet (#1775).
  const mobileSheet = (
    <ResponsiveModal open={sheetOpen} onOpenChange={setSheetOpen}>
      {moreButton(() => setSheetOpen(true))}
      <ResponsiveModalContent>
        <ResponsiveModalHeader>
          <ResponsiveModalTitle>
            {row.requester.name} · {row.planTitle}
          </ResponsiveModalTitle>
        </ResponsiveModalHeader>
        <div className="flex flex-col gap-2">
          {actions.primary && renderAction(actions.primary, "default")}
          {actions.secondary.map((action) => (
            <span key={action.kind} className="contents">
              {renderAction(action, "ghost")}
            </span>
          ))}
        </div>
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
  const hasSecondary = actions.secondary.length > 0;
  const menuForViewport = isDesktop ? desktopMenu : mobileSheet;
  const secondaryMenu = hasSecondary ? menuForViewport : null;

  return (
    <li
      className={cn(
        "flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-4 shadow-elevation-1 sm:px-4 lg:flex-row lg:items-center lg:gap-4",
        selected && "border-foreground",
        focused && "ring-2 ring-inset ring-primary/40",
      )}
      id={`request-${row.id}`}
      data-row-id={row.id}
      data-kind={row.kind}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        {selectable ? (
          <Checkbox
            className="mt-1 h-5 w-5 sm:h-4 sm:w-4"
            checked={selected}
            disabled={busy}
            onCheckedChange={(checked) => onSelect(checked === true)}
            aria-label={`Select ${row.requester.name}'s request for batch approval`}
          />
        ) : (
          <span className="mt-1 h-4 w-4 shrink-0" aria-hidden />
        )}
        {row.requester.image ? (
          <Image
            src={row.requester.image}
            alt=""
            width={40}
            height={40}
            className="h-8 w-8 shrink-0 rounded-full object-cover sm:h-10 sm:w-10"
          />
        ) : (
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted sm:h-10 sm:w-10">
            <User className="h-4 w-4 text-muted-foreground" aria-hidden />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words font-semibold text-foreground">
              {row.requester.name}
            </span>
            <KindPill>{KIND_LABEL[row.kind]}</KindPill>
            {row.requestedStartPassed && (
              <StatusBadge
                label={REQUESTED_TIME_PASSED}
                tone="critical"
                size="sm"
              />
            )}
            <span className="lg:hidden">
              <StatusBadge {...badge} size="sm" />
            </span>
          </div>
          <p className="mt-0.5 break-words text-sm text-muted-foreground">
            {row.planTitle}
          </p>
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 sm:flex sm:flex-wrap sm:gap-x-8">
            <Fact fact={money} money />
            {facts.map((fact) => (
              <Fact key={fact.label} fact={fact} />
            ))}
          </dl>
          {row.requestNotes?.trim() ? (
            <p
              className="mt-3 line-clamp-3 max-w-2xl break-words rounded-lg bg-muted/60 px-3 py-2 text-sm text-foreground"
              title={row.requestNotes.trim()}
            >
              {row.requestNotes.trim()}
            </p>
          ) : null}
          {proposalLine(row, viewer) && (
            <p className="mt-2 text-[13px] text-muted-foreground">
              {proposalLine(row, viewer)}
            </p>
          )}
          {row.checkoutHold && (
            <p className="mt-2 text-[13px] text-muted-foreground">
              {CHECKOUT_HOLD_LINE}
            </p>
          )}
          {note && (
            <p
              className="mt-2 text-[13px] text-muted-foreground"
              aria-live="polite"
            >
              {note}
            </p>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between gap-3 pl-7 lg:pl-0">
        <div className="flex items-center gap-3">
          <span className="hidden lg:inline-flex">
            <StatusBadge {...badge} size="sm" />
          </span>
          {showCountdown && deadline && <Countdown deadline={deadline} />}
        </div>
        <div className="flex items-center gap-1.5">
          {actions.primary && renderAction(actions.primary, "default")}
          {secondaryMenu}
        </div>
      </div>
    </li>
  );
}
