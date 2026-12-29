"use client";

import { ListRow } from "@/components/dashboard/backoffice/record-parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { OperatorTime } from "@/lib/time/operator-time";
import { operatorEndKind } from "@/lib/time/operator-zone";
import type { Tone } from "@/lib/ui/tone";

import type {
  MaintenancePhase,
  MaintenanceWindow,
} from "./maintenance-schemas";

/** A window's phase: how far it went while running, "Ended" once it is over. */
const PHASE_BADGE: Record<MaintenancePhase, { label: string; tone: Tone }> = {
  OFF: { label: "Over", tone: "neutral" },
  DEGRADED: { label: "Paused", tone: "warning" },
  OFFLINE: { label: "Offline", tone: "critical" },
};

/** The times the site was paused or closed that are over, newest first. */
export function MaintenanceHistory({
  history,
}: Readonly<{ history: MaintenanceWindow[] }>) {
  return (
    <Panel title="Earlier times">
      <PanelRows>
        {history.map((window) => (
          <ListRow
            roomy
            key={window.id}
            title={window.reason || "No reason was written"}
            detail={
              <>
                <OperatorTime value={window.startedAt} />
                {window.startedAt && window.endedAt && (
                  <>
                    {" to "}
                    <OperatorTime
                      value={window.endedAt}
                      kind={operatorEndKind(window.startedAt, window.endedAt)}
                    />
                  </>
                )}
              </>
            }
            meta={<StatusBadge {...PHASE_BADGE[window.phase]} />}
          />
        ))}
      </PanelRows>
    </Panel>
  );
}
