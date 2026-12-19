"use client";

import { TYPED_CONFIRM_WORDS } from "@/lib/ui/typed-confirm";
import { Loader2 } from "lucide-react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { MaintenanceBookingRemediation } from "@/components/dashboard/MaintenanceBookingRemediation";
import { Section } from "@/components/dashboard/Section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";

import { MaintenanceBypassSecret } from "./maintenance/MaintenanceBypassSecret";
import { MaintenanceHistory } from "./maintenance/MaintenanceHistory";
import { MaintenancePreflight } from "./maintenance/MaintenancePreflight";
import { MaintenanceStateLine } from "./maintenance/MaintenanceStateLine";
import { useMaintenance } from "./maintenance/useMaintenance";

const OFFLINE_EFFECT =
  "Every visitor sees the maintenance page and all system jobs stop until you end maintenance.";

/**
 * Starts, changes and ends platform maintenance. Every change needs the
 * reason typed first: it is shown in the banner and kept in the audit log.
 */
export default function MaintenanceControls() {
  const maintenance = useMaintenance();
  const {
    state,
    history,
    actionLoading,
    reason,
    estimatedEnd,
    bypassSecret,
    bypassCookieToken,
  } = maintenance;

  if (maintenance.loading) {
    return (
      <output aria-busy="true" className="block max-w-4xl space-y-6">
        <span className="sr-only">Loading…</span>
        <Skeleton className="h-6 w-64" />
        <Skeleton className="h-40 rounded-xl" />
      </output>
    );
  }

  if (!state) {
    return (
      <ErrorState
        title="Maintenance status unavailable"
        description="The current state could not be loaded. Refresh before changing maintenance."
        onRetry={() => void maintenance.fetchState()}
        retryLabel="Refresh status"
      />
    );
  }

  const isActive = state.phase !== "OFF";
  const blocked = actionLoading || reason.trim().length < 5;
  const spinner = actionLoading && (
    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
  );

  return (
    <div className="max-w-4xl space-y-6">
      <MaintenanceStateLine state={state} history={history} />

      {!isActive && (
        <MaintenancePreflight
          preflight={maintenance.preflight}
          loading={maintenance.preflightLoading}
          onRun={() => void maintenance.runPreflight()}
        />
      )}

      <Section
        variant="card"
        title="Controls"
        description={
          isActive
            ? undefined
            : "Degraded shows learners a warning banner. Offline shows everyone the maintenance page."
        }
      >
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="reason">
                Reason{" "}
                <span className="font-normal text-muted-foreground">
                  (shown in banner)
                </span>
              </Label>
              <Input
                id="reason"
                value={reason}
                onChange={(e) => maintenance.setReason(e.target.value)}
                placeholder="Database migration, deployment..."
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="eta">
                Estimated end, IST (does not reopen the site)
              </Label>
              <Input
                id="eta"
                type="datetime-local"
                value={estimatedEnd}
                onChange={(e) => maintenance.setEstimatedEnd(e.target.value)}
              />
            </div>
          </div>

          {isActive ? (
            <div className="flex flex-wrap gap-3 pt-2">
              {maintenance.hasEdits && (
                <Button
                  onClick={() => void maintenance.update()}
                  disabled={blocked}
                >
                  {spinner}
                  Save changes
                </Button>
              )}
              {state.phase === "DEGRADED" && (
                <ConfirmDialog
                  trigger={
                    <Button disabled={blocked} variant="destructive">
                      Escalate to offline
                    </Button>
                  }
                  title="Escalate to offline?"
                  description={OFFLINE_EFFECT}
                  confirmLabel="Go offline"
                  tone="destructive"
                  requireTyped={TYPED_CONFIRM_WORDS.offline}
                  warning={OFFLINE_EFFECT}
                  onConfirm={() =>
                    maintenance.update("OFFLINE", TYPED_CONFIRM_WORDS.offline)
                  }
                />
              )}
              {state.phase === "OFFLINE" && (
                <>
                  {/* A retry can land after the site moved to DEGRADED, so it is typed like any step into OFFLINE. */}
                  <ConfirmDialog
                    trigger={
                      <Button variant="outline" disabled={blocked}>
                        Retry offline setup
                      </Button>
                    }
                    title="Retry taking the site offline?"
                    description={OFFLINE_EFFECT}
                    confirmLabel="Go offline"
                    tone="destructive"
                    requireTyped={TYPED_CONFIRM_WORDS.offline}
                    warning={OFFLINE_EFFECT}
                    onConfirm={() =>
                      maintenance.update("OFFLINE", TYPED_CONFIRM_WORDS.offline)
                    }
                  />
                  <Button
                    variant="secondary"
                    onClick={() => void maintenance.update("DEGRADED")}
                    disabled={blocked}
                  >
                    Downgrade to degraded
                  </Button>
                </>
              )}
              <Button
                onClick={() => void maintenance.end()}
                disabled={blocked}
                variant="outline"
              >
                End maintenance
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap gap-3 pt-2">
              <Button
                variant="secondary"
                onClick={() => void maintenance.start("DEGRADED")}
                disabled={blocked}
              >
                {spinner}
                Start degraded mode
              </Button>
              {history[0]?.phase === "OFF" && (
                <Button
                  variant="outline"
                  onClick={() => void maintenance.end()}
                  disabled={blocked}
                >
                  Retry recovery
                </Button>
              )}
              {/* Taking the whole site down is confirmed by typing the word. */}
              <ConfirmDialog
                trigger={
                  <Button disabled={blocked} variant="destructive">
                    {spinner}
                    Start offline mode
                  </Button>
                }
                title="Take the site offline?"
                description={OFFLINE_EFFECT}
                confirmLabel="Go offline"
                tone="destructive"
                requireTyped={TYPED_CONFIRM_WORDS.offline}
                warning={OFFLINE_EFFECT}
                onConfirm={() =>
                  maintenance.start("OFFLINE", TYPED_CONFIRM_WORDS.offline)
                }
              />
            </div>
          )}
        </div>
      </Section>

      {history[0] && (
        <MaintenanceBookingRemediation
          key={history[0].id}
          windowId={history[0].id}
        />
      )}

      {bypassSecret && (
        <MaintenanceBypassSecret
          secret={bypassSecret}
          cookieToken={bypassCookieToken}
        />
      )}

      {history.length > 0 && <MaintenanceHistory history={history} />}
    </div>
  );
}
