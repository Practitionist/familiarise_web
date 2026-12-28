"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, CreditCard, MessageSquare } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { isApprovedStatus } from "@/lib/appointments/status";
import {
  appointmentStatusChip,
  appointmentStatusLine,
  isDeadOccurrence,
  isDeliberateEnd,
} from "@/lib/appointments/occurrences";
import type {
  AppointmentActionAdapter,
  AppointmentChatTarget,
} from "@/lib/appointments/adapter";
import type {
  AppointmentVM,
  NeedsActionReason,
} from "@/lib/appointments/view-model";
import { bookingPayHref } from "@/lib/appointments/trial-checkout-href";
import { cn } from "@/utils/tailwind";
import { isExternalPayHref } from "@/lib/payments/pay-link-href";
import { useZonedFormat } from "@/lib/time/zoned-format";
import { SUPPORT_PATH } from "@/lib/appointments/new-time-door";
import { CountdownBadge } from "./CountdownBadge";
import { formatRole } from "@/components/collaborators/format";
import { KIND_LABEL } from "./AppointmentRow";
import { RowPrimaryAction } from "./RowPrimaryAction";
import { SessionTimeline } from "./SessionTimeline";
import { CounterpartAvatar } from "./CounterpartAvatar";
import { clockTime, timeRangeParts } from "@/lib/time/time-range";
import { useZoneClock } from "@/lib/time/use-zone-clock";

/** The note a row with no live session shows in place of its timeline. */
const NO_SESSION_NOTE: Partial<Record<NeedsActionReason, string>> = {
  UNSCHEDULED: "No sessions scheduled yet. Set the times to get started.",
  AWAITING_SCHEDULING:
    "Awaiting scheduling — the expert places the sessions next.",
};

/** A booking with no session left gets its new time from the expert; support is the way to help. */
function NeedsNewTimeNote({
  vm,
  role,
}: {
  vm: AppointmentVM;
  role: AppointmentActionAdapter["role"];
}) {
  const requestId =
    vm.raw.appointment?.consultationId ?? vm.raw.appointment?.mentorshipId;
  if (role === "expert" && isApprovedStatus(vm.status) && requestId) {
    return (
      <>This booking has no session time any more. Use Set times to pick one.</>
    );
  }
  const lead =
    role === "learner"
      ? `${vm.counterpart.name} will place a new time.`
      : "This booking has no session time any more.";
  return (
    <>
      {lead} Need help?{" "}
      <Link href={SUPPORT_PATH} className="font-medium underline">
        Contact support
      </Link>
    </>
  );
}

interface AppointmentSheetProps {
  vm: AppointmentVM | null;
  onOpenChange: (open: boolean) => void;
  adapter: AppointmentActionAdapter;
  sponsoredLabel?: string | null;
  joinWindowMs?: number;
  /** Chat actions open the chat sheet through this instead of navigating to Messages. */
  onOpenChat?: (target: AppointmentChatTarget) => void;
}

/**
 * Slide-over summary for a row click: schedule + countdown, full session
 * timeline, payment/sponsorship notes, quick actions, and the link to the
 * full detail page when one exists.
 */
export function AppointmentSheet({
  vm,
  onOpenChange,
  adapter,
  sponsoredLabel,
  joinWindowMs,
  onOpenChat,
}: AppointmentSheetProps) {
  const router = useRouter();
  const format = useZonedFormat();
  const { zone } = useZoneClock();
  if (!vm) return null;

  const action = adapter.primaryAction(vm);
  const overflow = adapter.overflowItems(vm);
  const detailHref = adapter.detailHref(vm);
  const payHref = bookingPayHref(vm);
  const statusLine = appointmentStatusLine(vm, adapter.role);
  const anchorSession = vm.nextAt
    ? vm.occurrences.find((s) => s.startsAt.getTime() === vm.nextAt?.getTime())
    : undefined;
  const hours =
    vm.nextAt && anchorSession?.endsAt
      ? timeRangeParts(vm.nextAt, anchorSession.endsAt, zone)
      : null;
  const anchorDeliberatelyEnded = anchorSession
    ? isDeliberateEnd({
        endedAt: anchorSession.meetingEndedAt,
        endedReason: anchorSession.meetingEndedReason,
      })
    : false;
  const anchorOver = vm.nextAt
    ? anchorDeliberatelyEnded ||
      (anchorSession?.endsAt?.getTime() ??
        vm.nextAt.getTime() + 60 * 60 * 1000) < Date.now()
    : false;
  // Once a seat is given back, the sessions after that are the event's, not this learner's.
  const seatEndedAt = vm.seatReleasedAt ? new Date(vm.seatReleasedAt) : null;
  const sessions = seatEndedAt
    ? vm.occurrences.filter((s) => s.startsAt < seatEndedAt)
    : vm.occurrences;
  const liveOccurrences = sessions.filter((s) => !isDeadOccurrence(s));
  const hasConcreteSessions = liveOccurrences.some((s) => !s.isTentative);
  const allTentative = liveOccurrences.length > 0 && !hasConcreteSessions;
  const sessionsTotal = vm.group?.total ?? 0;
  // A plan's sold sessions with no confirmed time, a voided one among them; a finished booking owes none.
  // A class returns a session its host cancelled at once, so it never waits for a time.
  const withoutTime =
    vm.kind !== "MENTORSHIP" ||
    vm.bucket === "past" ||
    vm.bucket === "cancelled"
      ? 0
      : sessionsTotal -
        liveOccurrences.filter(
          (s) => !s.isTentative && s.completionStatus !== "VOIDED",
        ).length;

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-md max-h-[100dvh]">
        <SheetHeader className="shrink-0 space-y-3 border-b border-border px-5 py-5 text-left sm:px-6 sm:py-6">
          <div className="flex items-start gap-3">
            <CounterpartAvatar
              counterpart={vm.counterpart}
              className="h-11 w-11 border border-border shrink-0"
              fallbackClassName="text-sm font-medium"
            />
            <div className="min-w-0">
              <SheetTitle className="text-base leading-snug">
                {vm.title}
              </SheetTitle>
              <SheetDescription className="mt-0.5">
                {KIND_LABEL[vm.kind]}
                {vm.meta ? ` · ${vm.meta}` : ""}
                {vm.counterpart.audience
                  ? ""
                  : ` · with ${vm.counterpart.name}`}
              </SheetDescription>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              {...appointmentStatusChip(vm, adapter.role)}
              withDot
              size="sm"
            />
            {sponsoredLabel && (
              <span className="rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 px-1.5 py-px text-[10px] font-medium">
                Sponsored · {sponsoredLabel}
              </span>
            )}
            {vm.collaboratorRole && (
              <span className="rounded bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300 px-1.5 py-px text-[10px] font-medium">
                Your role: {formatRole(vm.collaboratorRole)}
              </span>
            )}
            {vm.kind === "TRIAL" && (
              <span className="rounded bg-muted text-muted-foreground px-1.5 py-px text-[10px] font-medium">
                Trial booking — direct chat requires a paid plan
              </span>
            )}
          </div>
          {statusLine && statusLine !== vm.meta && (
            <p className="text-xs text-muted-foreground">{statusLine}</p>
          )}
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-6 sm:py-6">
          <div className="space-y-5">
            {/* Next session */}
            {vm.nextAt && (
              <div className="rounded-lg bg-muted border border-border p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-1">
                  {vm.bucket === "past" || anchorOver
                    ? "Last session"
                    : "Next session"}
                </p>
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-foreground tabular-nums">
                    {format(vm.nextAt, "EEE, d MMM yyyy")} ·{" "}
                    {hours?.from ?? clockTime(vm.nextAt, zone)}
                    {hours && (
                      <span className="text-muted-foreground font-normal">
                        {" – "}
                        {hours.to}
                      </span>
                    )}
                  </p>
                  {vm.bucket !== "past" && vm.bucket !== "cancelled" && (
                    <CountdownBadge
                      targetDate={vm.nextAt}
                      sessionEndDate={anchorSession?.endsAt ?? undefined}
                      meetingEnded={anchorDeliberatelyEnded}
                    />
                  )}
                </div>
              </div>
            )}

            {/* Group progress */}
            {vm.group && vm.group.total > 0 && (
              <div>
                <div className="flex items-center justify-between text-xs text-muted-foreground mb-1.5">
                  <span>Progress</span>
                  <span className="font-medium text-foreground">
                    {vm.group.completed} of {vm.group.total} sessions done
                  </span>
                </div>
                <Progress
                  value={
                    vm.group.total > 0
                      ? (vm.group.completed / vm.group.total) * 100
                      : 0
                  }
                  className="h-2"
                />
              </div>
            )}

            {/* Timeline (tentative-only / slot-less rows get a note instead) */}
            {!seatEndedAt && (allTentative || sessions.length === 0) && (
              <p className="text-xs text-muted-foreground rounded-lg bg-muted border border-border p-3">
                {allTentative ? (
                  "Awaiting schedule confirmation."
                ) : vm.needsActionReason === "NEEDS_RESCHEDULING" ? (
                  <NeedsNewTimeNote vm={vm} role={adapter.role} />
                ) : (
                  ((vm.needsActionReason &&
                    NO_SESSION_NOTE[vm.needsActionReason]) ??
                  "No sessions scheduled yet.")
                )}
              </p>
            )}
            {hasConcreteSessions && (
              <div>
                <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground mb-2">
                  Sessions
                </p>
                <SessionTimeline
                  occurrences={sessions}
                  joinWindowMs={joinWindowMs}
                  isJoining={action.kind === "join" && !!action.busy}
                  onJoinSession={
                    action.kind === "join" && action.onClick
                      ? action.onClick
                      : undefined
                  }
                />
                {withoutTime > 0 && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    {withoutTime} of {sessionsTotal} sessions{" "}
                    {withoutTime === 1 ? "has" : "have"} no time yet.
                    {adapter.role === "learner" &&
                      " Any that never get a time are refunded when the plan ends."}
                  </p>
                )}
              </div>
            )}

            {/* Payment note */}
            {vm.needsActionReason === "PAY_NOW" && payHref && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-900/40 dark:bg-amber-900/20 p-3">
                <p className="text-xs text-amber-800 dark:text-amber-300 mb-2">
                  Complete payment to confirm this booking.
                </p>
                <Button
                  size="sm"
                  className="w-full bg-amber-500 hover:bg-amber-600 text-white dark:bg-amber-600 dark:hover:bg-amber-500"
                  onClick={() => {
                    // #1167/#1429/#1775 P-1 — one shared answer: the trial's
                    // branded page or our pay page (SPA push), else a hosted link.
                    if (isExternalPayHref(payHref)) {
                      window.open(payHref, "_blank", "noopener,noreferrer");
                      return;
                    }
                    router.push(payHref);
                  }}
                >
                  <CreditCard className="h-4 w-4 mr-2" />
                  Pay Now to Confirm
                </Button>
              </div>
            )}

            {/* Actions — the sheet IS the "view", so a bare View primary is
              redundant here; only stateful actions render. */}
            {(action.kind !== "view" || overflow.length > 0 || detailHref) && (
              <div className="space-y-2 border-t border-border pt-4">
                {action.kind !== "view" && (
                  <div className="[&>*]:w-full">
                    <RowPrimaryAction action={action} size="default" />
                  </div>
                )}
                {overflow.length > 0 && (
                  <div className="grid grid-cols-2 gap-2">
                    {overflow.map((item) => {
                      const destructiveClassName = item.destructive
                        ? "text-red-600 border-red-200 hover:bg-red-50 dark:text-red-400 dark:border-red-900/40 dark:hover:bg-red-900/20"
                        : undefined;
                      const { chat } = item;
                      if (chat && onOpenChat) {
                        return (
                          <Button
                            key={item.key}
                            variant="outline"
                            size="sm"
                            disabled={item.disabled}
                            onClick={() => onOpenChat(chat)}
                          >
                            <MessageSquare className="mr-1.5 h-4 w-4 shrink-0" />
                            <span className="truncate">{item.label}</span>
                          </Button>
                        );
                      }
                      if (item.href && !item.disabled) {
                        return (
                          <Button
                            key={item.key}
                            variant="outline"
                            size="sm"
                            asChild
                            className={destructiveClassName}
                          >
                            <Link href={item.href}>{item.label}</Link>
                          </Button>
                        );
                      }
                      return (
                        <Button
                          key={item.key}
                          variant="outline"
                          size="sm"
                          disabled={item.disabled}
                          onClick={item.onClick}
                          className={cn(
                            destructiveClassName,
                            item.blockedBecause &&
                              "col-span-2 h-auto flex-col whitespace-normal py-2",
                          )}
                        >
                          {item.label}
                          {item.blockedBecause && (
                            <span className="text-xs font-normal">
                              {item.blockedBecause}
                            </span>
                          )}
                        </Button>
                      );
                    })}
                  </div>
                )}
                {detailHref && (
                  <Button variant="ghost" size="sm" className="w-full" asChild>
                    <Link href={detailHref}>
                      View full details
                      <ArrowUpRight className="h-3.5 w-3.5 ml-1" />
                    </Link>
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
