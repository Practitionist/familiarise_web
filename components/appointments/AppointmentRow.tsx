"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { Eye } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  appointmentStatusChip,
  appointmentStatusLine,
  getProximityLabel,
} from "@/lib/appointments/occurrences";
import { listedAt, noSessionLabel } from "@/lib/appointments/bucket";
import { groupProgressLabel } from "@/lib/appointments/class-progress";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { type ViewerZone, formatForViewer } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import { formatRole } from "@/components/collaborators/format";
import { RowPrimaryAction } from "./RowPrimaryAction";
import { RowOverflowMenu } from "./RowOverflowMenu";
import { CounterpartAvatar } from "./CounterpartAvatar";
import { timeRangeParts } from "@/lib/time/time-range";

export const KIND_LABEL: Record<AppointmentVM["kind"], string> = {
  CONSULTATION: "Consultation",
  MENTORSHIP: "Mentorship",
  WEBINAR: "Webinar",
  CLASS: "Class",
  TRIAL: "Trial",
};

interface AppointmentRowProps {
  vm: AppointmentVM;
  adapter: AppointmentActionAdapter;
  /** Times render in this zone on the server and the client alike (hydration #418). */
  viewerZone: ViewerZone;
  /** "Sponsored · <Org>" label resolved by the shell from session memberships. */
  sponsoredLabel?: string | null;
  onOpen?: (vm: AppointmentVM) => void;
  highlighted?: boolean;
  /** Expert Requests URL: pre-confirmation rows link there. */
  requestsHref?: string;
  registerRef?: (el: HTMLDivElement | null) => void;
}

/** The time a row or table cell shows, or the words that stand for one. */
export function rowTime(vm: AppointmentVM, viewerZone: ViewerZone) {
  // An open move keeps its session's time until answered; the chip says "Being moved".
  const shownAt = listedAt(vm);
  const endOfAnchor = shownAt
    ? vm.occurrences.find(
        (s) => s.startsAt.getTime() === shownAt.getTime() && s.endsAt,
      )?.endsAt
    : null;
  // Labelled when the zone is not the viewer's own (a fallback zone), or the clocks repeat this time.
  const hours =
    shownAt && endOfAnchor
      ? timeRangeParts(shownAt, endOfAnchor, viewerZone.zone, {
          named: !viewerZone.own,
        })
      : null;
  // A seat given back has no time of its own; its line says when it ended.
  const noTimeLabel = vm.seatReleasedAt
    ? null
    : noSessionLabel(vm.needsActionReason);
  const timeLabel = shownAt
    ? (hours?.from ?? formatForViewer(shownAt, viewerZone, "h:mm a"))
    : noTimeLabel;

  return { at: shownAt, label: timeLabel, hours };
}

export function AppointmentRow({
  vm,
  adapter,
  viewerZone,
  sponsoredLabel,
  onOpen,
  highlighted = false,
  requestsHref,
  registerRef,
}: AppointmentRowProps) {
  const action = adapter.primaryAction(vm);
  const overflow = adapter.overflowItems(vm);
  const badge = appointmentStatusChip(vm, adapter.role);
  // An ended row says why, as its page does.
  const endedLine =
    vm.bucket === "cancelled" ? appointmentStatusLine(vm, adapter.role) : "";
  const proximity =
    vm.bucket === "past" || vm.bucket === "cancelled"
      ? null
      : getProximityLabel(vm.nextAt, viewerZone.zone);

  const { label: timeLabel, hours } = rowTime(vm, viewerZone);

  const open = onOpen ? () => onOpen(vm) : undefined;
  const opensRow = action.kind === "view" && !action.onClick && !action.href;

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      ref={registerRef}
      className={cn(
        "group relative flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-3 rounded-xl border border-border bg-card p-3 sm:p-4 transition-all",
        open && "hover:border-foreground/20 hover:shadow-md",
        highlighted &&
          "ring-2 ring-primary ring-offset-2 ring-offset-background",
        (vm.bucket === "past" || vm.bucket === "cancelled") && "opacity-80",
      )}
    >
      {/* Identity */}
      <div className="flex items-center gap-3 min-w-0 flex-1 sm:basis-56">
        <CounterpartAvatar
          counterpart={vm.counterpart}
          className="h-10 w-10 shrink-0 border border-border"
          fallbackClassName="text-xs font-medium"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            {open ? (
              // The one control that opens the booking; its hit area is the whole row.
              <button
                type="button"
                onClick={open}
                className="truncate rounded-sm text-left text-sm font-medium text-foreground after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring"
              >
                {vm.title}
              </button>
            ) : (
              <p className="font-medium text-sm text-foreground truncate">
                {vm.title}
              </p>
            )}
            <span className="hidden sm:inline-flex shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              {KIND_LABEL[vm.kind]}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground mt-0.5">
            {/* A host's own webinar or class has no one person to name. */}
            {!vm.counterpart.audience && (
              <span className="truncate">{vm.counterpart.name}</span>
            )}
            {vm.collaboratorRole && (
              <span className="shrink-0 rounded bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300 px-1.5 py-px text-[10px] font-medium">
                {formatRole(vm.collaboratorRole)}
              </span>
            )}
            {/* An end line wraps: its money comes last. */}
            {vm.meta && (
              <span className={endedLine === vm.meta ? undefined : "truncate"}>
                {vm.meta}
              </span>
            )}
            {endedLine && endedLine !== vm.meta && <span>{endedLine}</span>}
            {vm.group && (
              <span className="shrink-0 font-medium text-foreground/80">
                {groupProgressLabel(vm.group)}
              </span>
            )}
            {vm.bucket === "inRequests" && requestsHref && (
              // Requests owns pre-confirmation work; the row points there.
              <Link
                href={requestsHref}
                className="relative z-10 shrink-0 rounded border border-border bg-muted px-1.5 py-px text-[10px] font-medium text-foreground hover:bg-accent"
              >
                In Requests
              </Link>
            )}
            {sponsoredLabel && (
              <span className="shrink-0 rounded bg-indigo-50 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300 px-1.5 py-px text-[10px] font-medium">
                Sponsored · {sponsoredLabel}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Schedule + status + actions; on a phone the actions wrap under the time. */}
      <div className="flex flex-wrap sm:flex-nowrap items-center justify-between sm:justify-end gap-3 sm:gap-4 pl-[52px] sm:pl-0 sm:ml-auto">
        <div className="text-right shrink-0">
          <p className="text-sm font-medium text-foreground tabular-nums">
            {timeLabel}
            {hours && (
              <span className="text-muted-foreground font-normal">
                {" – "}
                {hours.to}
              </span>
            )}
          </p>
          {proximity && (
            <p className="text-[11px] text-muted-foreground">{proximity}</p>
          )}
        </div>
        <StatusBadge {...badge} withDot size="sm" />
        <div className="flex items-center gap-1.5 ml-auto sm:ml-0">
          {opensRow ? (
            // Looks like the button it was; the title is the control, so it is read once.
            <span
              aria-hidden
              className={cn(
                buttonVariants({ variant: "outline", size: "sm" }),
                "h-10 px-3 text-xs font-medium sm:h-8",
              )}
            >
              <Eye className="mr-1.5 h-3.5 w-3.5" />
              {action.label}
            </span>
          ) : (
            <div className="relative z-10">
              <RowPrimaryAction action={action} context={vm.title} />
            </div>
          )}
          <div className="relative z-10">
            <RowOverflowMenu items={overflow} context={vm.title} />
          </div>
        </div>
      </div>
    </motion.div>
  );
}
