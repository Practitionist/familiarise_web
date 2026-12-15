"use client";

import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

import type {
  MaintenancePhase,
  MaintenanceWindow,
} from "./maintenance-schemas";

/** A window's phase: how far it went while running, "Ended" once it is over. */
const PHASE_BADGE: Record<MaintenancePhase, { label: string; tone: Tone }> = {
  OFF: { label: "Ended", tone: "neutral" },
  DEGRADED: { label: "Degraded", tone: "warning" },
  OFFLINE: { label: "Offline", tone: "critical" },
};

const COLUMNS: ResponsiveColumn<MaintenanceWindow>[] = [
  {
    key: "phase",
    header: "Phase",
    cell: (window) => <StatusBadge {...PHASE_BADGE[window.phase]} />,
  },
  {
    key: "reason",
    header: "Reason",
    primary: true,
    cell: (window) => (
      <span className="line-clamp-2 max-w-sm">{window.reason || "—"}</span>
    ),
  },
  {
    key: "started",
    header: "Started",
    className: "whitespace-nowrap",
    cell: (window) => <OperatorTime value={window.startedAt} />,
  },
  {
    key: "ended",
    header: "Ended",
    className: "whitespace-nowrap",
    cell: (window) => <OperatorTime value={window.endedAt} />,
  },
];

/** The last 20 maintenance windows, newest first. */
export function MaintenanceHistory({
  history,
}: Readonly<{ history: MaintenanceWindow[] }>) {
  return (
    <Section variant="card" title="History">
      <ResponsiveTable<MaintenanceWindow>
        columns={COLUMNS}
        rows={history}
        getRowId={(window) => window.id}
      />
    </Section>
  );
}
