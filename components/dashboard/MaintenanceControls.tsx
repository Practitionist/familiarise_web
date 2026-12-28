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
import {
  activeWindow,
  type MaintenancePhase,
} from "./maintenance/maintenance-schemas";
import { MaintenanceBypassSecret } from "./maintenance/MaintenanceBypassSecret";
import { MaintenanceHistory } from "./maintenance/MaintenanceHistory";
import { MaintenancePreflight } from "./maintenance/MaintenancePreflight";
import { MaintenanceStateLine } from "./maintenance/MaintenanceStateLine";
import {
  useMaintenance,
  type MaintenanceInput,
  type SiteSeen,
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
  /** The open step, bound to the window and phase it was opened on. */
  const [step, setStep] = useState<{ what: SiteChange; seen: SiteSeen } | null>(
    null,
  );
  const [sending, setSending] = useState(false);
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
          description={
            <>
              {site.refusal && (
                <span role="alert" className="block">
                  Your last change was refused: {site.refusal}
                </span>
              )}
              Load it again before you change anything.
            </>
          }
          onRetry={() => {
            setStep(null);
            void site.fetchState();
          }}
        />
      </Panel>
    );
  }

  const past = history.filter((window) => window.phase === "OFF");
  const lastEnded = state.phase === "OFF" && history[0]?.phase === "OFF";
  const now: SiteSeen = {
    windowId: activeWindow(history)?.id ?? null,
    phase: state.phase,
  };
  const moved =
    step !== null &&
    !sending &&
    (step.seen.windowId !== now.windowId || step.seen.phase !== now.phase);
  const openStep = (what: SiteChange) => {
    setSending(false);
    setStep({ what, seen: now });
  };
  const apply = async (
    next: SiteChange,
    seen: SiteSeen,
    input: MaintenanceInput,
    typed?: string,
  ): Promise<void> => {
    switch (next) {
      case "pause":
        return site.start(seen, "DEGRADED", input);
      case "offline":
        return seen.phase === "OFF"
          ? site.start(seen, "OFFLINE", input, typed)
          : site.update(seen, "OFFLINE", input, typed);
      // Typed like any step into closing the site.
      case "offline-again":
        return site.update(seen, "OFFLINE", input, typed);
      case "back-to-pause":
        return site.update(seen, "DEGRADED", input);
      case "words":
        return site.update(seen, undefined, input);
      case "open":
      case "open-again":
        return site.end(seen, input.reason);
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
                onClick={() => openStep(next)}
              >
                {label}
              </Button>
            ))}
            {lastEnded && (
              <Button
                variant="ghost"
                className="min-h-10"
                onClick={() => openStep("open-again")}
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
      {step && (
        <ChangeSiteDialog
          change={step.what}
          state={state}
          moved={moved}
          onConfirm={async (input, typed) => {
            // What this change itself does to the site is not somebody else's change.
            setSending(true);
            try {
              await apply(step.what, step.seen, input, typed);
              setStep(null);
            } finally {
              setSending(false);
            }
          }}
          onClose={() => setStep(null)}
        />
      )}
    </div>
  );
}
