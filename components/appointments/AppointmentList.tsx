"use client";

import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import type { AppointmentVM } from "@/lib/appointments/view-model";
import type { ViewerZone } from "@/lib/time/viewer-zone";
import { filedAt } from "@/lib/appointments/bucket";
import { groupKeyOf, type ListGroup } from "@/lib/appointments/list-view";
import { AppointmentRow } from "./AppointmentRow";
import { DayGroupHeader } from "./DayGroupHeader";

interface AppointmentListProps {
  /** One page of rows, already in the order they are shown. */
  vms: AppointmentVM[];
  group?: ListGroup;
  /** Rows per group across every page, named beside a type or person heading. */
  groupCounts?: ReadonlyMap<string, number>;
  adapter: AppointmentActionAdapter;
  viewerZone: ViewerZone;
  resolveSponsoredLabel?: (orgId: string | null) => string | null;
  onOpen?: (vm: AppointmentVM) => void;
  highlightedId?: string | null;
  registerRowRef?: (id: string, el: HTMLElement | null) => void;
  /** Expert Requests URL for "In Requests" chips. */
  requestsHref?: string;
}

export function AppointmentList({
  vms,
  group = "day",
  groupCounts,
  adapter,
  viewerZone,
  resolveSponsoredLabel,
  onOpen,
  highlightedId,
  registerRowRef,
  requestsHref,
}: AppointmentListProps) {
  const groups: Array<{ key: string; vms: AppointmentVM[] }> = [];
  for (const vm of vms) {
    const key = groupKeyOf(vm, group, viewerZone.zone);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.vms.push(vm);
    else groups.push({ key, vms: [vm] });
  }

  return (
    <div className="space-y-3">
      {groups.map(({ key, vms: rows }) => (
        <div key={key} className="space-y-2">
          {group === "day" ? (
            <DayGroupHeader date={filedAt(rows[0])} zone={viewerZone.zone} />
          ) : (
            <h2 className="pt-1 text-sm font-semibold text-foreground">
              {key}
              <span className="ml-2 font-normal tabular-nums text-muted-foreground">
                {groupCounts?.get(key) ?? rows.length}
              </span>
            </h2>
          )}
          {rows.map((vm) => (
            <AppointmentRow
              key={vm.id}
              vm={vm}
              adapter={adapter}
              viewerZone={viewerZone}
              sponsoredLabel={
                resolveSponsoredLabel?.(vm.organizationId) ?? null
              }
              onOpen={onOpen}
              highlighted={highlightedId === vm.id}
              requestsHref={requestsHref}
              registerRef={
                registerRowRef ? (el) => registerRowRef(vm.id, el) : undefined
              }
            />
          ))}
        </div>
      ))}
    </div>
  );
}
