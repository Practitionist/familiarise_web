"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { formatRole } from "@/components/collaborators/format";
import {
  appointmentStatusChip,
  appointmentStatusLine,
} from "@/lib/appointments/occurrences";
import { groupProgressLabel } from "@/lib/appointments/class-progress";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { ListSort } from "@/lib/appointments/list-view";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import { formatForViewer, type ViewerZone } from "@/lib/time/viewer-zone";
import { cn } from "@/utils/tailwind";
import { KIND_LABEL, rowTime } from "./AppointmentRow";
import { RowPrimaryAction } from "./RowPrimaryAction";

interface AppointmentTableProps {
  /** One page of rows, already in the order they are shown. */
  vms: AppointmentVM[];
  sort: ListSort;
  onSortChange: (sort: ListSort) => void;
  adapter: AppointmentActionAdapter;
  viewerZone: ViewerZone;
  resolveSponsoredLabel?: (orgId: string | null) => string | null;
  onOpen: (vm: AppointmentVM) => void;
  highlightedId?: string | null;
  registerRowRef?: (id: string, el: HTMLElement | null) => void;
  requestsHref?: string;
}

function SortHeading({
  column,
  reverse,
  sort,
  onSortChange,
  children,
}: Readonly<{
  column: ListSort;
  /** The order a second press gives. */
  reverse?: ListSort;
  sort: ListSort;
  onSortChange: (sort: ListSort) => void;
  children: ReactNode;
}>) {
  const active = sort === column || sort === reverse;
  let Icon = ArrowUpDown;
  if (active) Icon = sort === column ? ArrowUp : ArrowDown;
  let direction: "ascending" | "descending" | undefined;
  if (active) direction = sort === column ? "ascending" : "descending";
  return (
    <th
      scope="col"
      aria-sort={direction}
      className="px-3 py-1 text-left font-medium first:pl-5"
    >
      <button
        type="button"
        onClick={() =>
          onSortChange(sort === column && reverse ? reverse : column)
        }
        className="inline-flex min-h-10 items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {children}
        <Icon
          className={cn("h-3.5 w-3.5", !active && "opacity-40")}
          aria-hidden
        />
      </button>
    </th>
  );
}

export function AppointmentTable({
  vms,
  sort,
  onSortChange,
  adapter,
  viewerZone,
  resolveSponsoredLabel,
  onOpen,
  highlightedId,
  registerRowRef,
  requestsHref,
}: Readonly<AppointmentTableProps>) {
  const heading = { sort, onSortChange };
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-elevation-1">
      <table className="w-full text-sm">
        <thead className="border-b border-border bg-muted/50 text-[13px] text-muted-foreground">
          <tr>
            <SortHeading column="soonest" reverse="latest" {...heading}>
              When
            </SortHeading>
            <SortHeading column="plan" {...heading}>
              Booking
            </SortHeading>
            <SortHeading column="type" {...heading}>
              Type
            </SortHeading>
            <SortHeading column="person" {...heading}>
              With
            </SortHeading>
            <th scope="col" className="px-3 text-left font-medium">
              Progress
            </th>
            <SortHeading column="status" {...heading}>
              Status
            </SortHeading>
            <th scope="col" className="pr-4">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {vms.map((vm) => {
            const action = adapter.primaryAction(vm);
            const { at, label, hours } = rowTime(vm, viewerZone);
            const sponsored = resolveSponsoredLabel?.(vm.organizationId);
            const endedLine =
              vm.bucket === "cancelled"
                ? appointmentStatusLine(vm, adapter.role)
                : "";
            return (
              <tr
                key={vm.id}
                ref={
                  registerRowRef ? (el) => registerRowRef(vm.id, el) : undefined
                }
                onClick={() => onOpen(vm)}
                className={cn(
                  "cursor-pointer transition-colors hover:bg-muted/50",
                  highlightedId === vm.id &&
                    "outline outline-2 -outline-offset-2 outline-primary",
                )}
              >
                <td className="whitespace-nowrap py-3 pl-5 pr-3 tabular-nums">
                  {at ? (
                    <>
                      <span className="font-medium">
                        {formatForViewer(at, viewerZone, "EEE d MMM")}
                      </span>
                      <span className="block text-xs text-muted-foreground">
                        {label}
                        {hours && ` – ${hours.to}`}
                      </span>
                    </>
                  ) : (
                    <span className="text-muted-foreground">
                      {label ?? "–"}
                    </span>
                  )}
                </td>
                <td className="min-w-[180px] px-3 py-2">
                  {/* The keyboard's way in; the row is the pointer's. */}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpen(vm);
                    }}
                    className="min-h-10 rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {vm.title}
                  </button>
                  {(vm.collaboratorRole || sponsored || endedLine) && (
                    <span className="block text-xs text-muted-foreground">
                      {[
                        vm.collaboratorRole && formatRole(vm.collaboratorRole),
                        sponsored && `Sponsored · ${sponsored}`,
                        endedLine,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                  {vm.bucket === "inRequests" && requestsHref && (
                    <Link
                      href={requestsHref}
                      onClick={(e) => e.stopPropagation()}
                      className="block text-xs font-medium underline"
                    >
                      In Requests
                    </Link>
                  )}
                </td>
                <td className="px-3 text-muted-foreground">
                  {KIND_LABEL[vm.kind]}
                </td>
                <td className="whitespace-nowrap px-3">
                  {vm.counterpart.audience ? "–" : vm.counterpart.name}
                </td>
                <td className="whitespace-nowrap px-3 tabular-nums text-muted-foreground">
                  {vm.group ? groupProgressLabel(vm.group) : "–"}
                </td>
                <td className="px-3">
                  <StatusBadge
                    {...appointmentStatusChip(vm, adapter.role)}
                    withDot
                    size="sm"
                  />
                </td>
                <td
                  className="pr-4 text-right"
                  onClick={(e) => e.stopPropagation()}
                >
                  {(action.kind !== "view" ||
                    action.onClick ||
                    action.href) && (
                    <RowPrimaryAction action={action} context={vm.title} />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
