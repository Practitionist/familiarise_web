"use client";

import { useState } from "react";

import { RowsLoading } from "@/components/dashboard/backoffice/record-parts";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { MaintenanceBookingRemediation } from "@/components/dashboard/MaintenanceBookingRemediation";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";

import {
  ChangeSiteDialog,
  type SiteChange,
} from "./maintenance/ChangeSiteDialog";
import type { MaintenancePhase } from "./maintenance/maintenance-schemas";
import { MaintenanceBypassSecret } from "./maintenance/MaintenanceBypassSecret";
import { MaintenanceHistory } from "./maintenance/MaintenanceHistory";
import { MaintenancePreflight } from "./maintenance/MaintenancePreflight";
import { MaintenanceStateLine } from "./maintenance/MaintenanceStateLine";
import {
  useMaintenance,
  type MaintenanceInput,
} from "./maintenance/useMaintenance";

type SiteAction = [change: SiteChange, label: string, danger?: "danger"];

/** What can be done to the site from each state, the usual step first. */
const ACTIONS: Record<MaintenancePhase, SiteAction[]> = {
  OFF: [
    ["pause", "Pause booking and payments"],
    ["offline", "Take it offline", "danger"],
  ],
  DEGRADED: [
    ["open", "Open the site"],
    ["words", "Change the words"],
    ["offline", "Take it offline", "danger"],
  ],
  OFFLINE: [
    ["open", "Open the site"],
    ["back-to-pause", "Let people look around"],
    ["words", "Change the words"],
    ["offline-again", "Try the closing again"],
  ],
};

/**
 * Whether the site is open, and the steps that pause it, close it and open it
 * again. Every step asks for words: people read them on the site, and they are
 * kept in the activity log.
 */
export default function MaintenanceControls() {
  const site = useMaintenance();
  const [change, setChange] = useState<SiteChange | null>(null);
  const { state, history } = site;

  if (site.loading) {
    return (
      <Panel>
        <RowsLoading rows={2} />
      </Panel>
    );
  }
  if (!state) {
    return (
      <Panel>
        <ErrorState
          title="We couldn’t read if the site is open"
          description="Load it again before you change anything."
          onRetry={() => void site.fetchState()}
        />
      </Panel>
    );
  }

  const past = history.filter((window) => window.phase === "OFF");
  const lastEnded = state.phase === "OFF" && history[0]?.phase === "OFF";
  const apply = async (
    next: SiteChange,
    input: MaintenanceInput,
    typed?: string,
  ): Promise<void> => {
    switch (next) {
      case "pause":
        return site.start("DEGRADED", input);
      case "offline":
        return state.phase === "OFF"
          ? site.start("OFFLINE", input, typed)
          : site.update("OFFLINE", input, typed);
      // A retry can land after the site moved on, so it is typed like any step into closing it.
      case "offline-again":
        return site.update("OFFLINE", input, typed);
      case "back-to-pause":
        return site.update("DEGRADED", input);
      case "words":
        return site.update(undefined, input);
      case "open":
      case "open-again":
        return site.end(input.reason);
    }
  };

  return (
    <div className="max-w-4xl space-y-6">
      <MaintenanceStateLine
        state={state}
        history={history}
        actions={
          <>
            {ACTIONS[state.phase].map(([next, label, danger]) => (
              <Button
                key={next}
                variant={danger ? "destructive" : "outline"}
                className="min-h-10"
                onClick={() => setChange(next)}
              >
                {label}
              </Button>
            ))}
            {lastEnded && (
              <Button
                variant="ghost"
                className="min-h-10"
                onClick={() => setChange("open-again")}
              >
                Something still looks closed
              </Button>
            )}
          </>
        }
      />
      {state.phase === "OFF" && (
        <MaintenancePreflight
          preflight={site.preflight}
          loading={site.preflightLoading}
          onRun={() => void site.runPreflight()}
        />
      )}
      {history[0] && (
        <MaintenanceBookingRemediation
          key={history[0].id}
          windowId={history[0].id}
        />
      )}
      {site.bypassSecret && (
        <MaintenanceBypassSecret
          secret={site.bypassSecret}
          cookieToken={site.bypassCookieToken}
        />
      )}
      {past.length > 0 && <MaintenanceHistory history={past} />}
      {change && (
        <ChangeSiteDialog
          change={change}
          state={state}
          onConfirm={(input, typed) => apply(change, input, typed)}
          onClose={() => setChange(null)}
        />
      )}
    </div>
  );
}
