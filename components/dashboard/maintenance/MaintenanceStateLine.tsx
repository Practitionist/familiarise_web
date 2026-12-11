"use client";

import Link from "next/link";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  activeWindow,
  type MaintenancePhase,
  type MaintenanceState,
  type MaintenanceWindow,
} from "./maintenance-schemas";

/** What a visitor meets in each phase. */
const PHASE_EFFECT: Record<Exclude<MaintenancePhase, "OFF">, string> = {
  DEGRADED: "Learners see a warning banner and the site stays open.",
  OFFLINE: "Learners see the maintenance page.",
};

/** Who started the window: the viewer, or a link to the other operator's account. */
function StartedBy({ userId }: Readonly<{ userId: string | null }>) {
  const { viewerId, basePath } = useBackofficeCapability();
  if (!userId) return null;
  if (userId === viewerId) return <> (started by you)</>;
  return (
    <>
      {" "}
      (started by{" "}
      <Link
        href={`${basePath}/users/${encodeURIComponent(userId)}`}
        className="underline underline-offset-2"
      >
        another admin
      </Link>
      )
    </>
  );
}

/** The page's first line: whether the site is live, or since when and by whom it is not. */
export function MaintenanceStateLine({
  state,
  history,
}: Readonly<{
  state: MaintenanceState;
  history: readonly MaintenanceWindow[];
}>) {
  if (state.phase === "OFF") {
    return (
      <p role="status" className="text-base font-medium text-foreground">
        The site is live.
      </p>
    );
  }
  const window = activeWindow(history);
  return (
    <div role="status" className="space-y-1">
      <p className="text-base font-medium text-foreground">
        Maintenance has been on
        {window?.startedAt && (
          <>
            {" "}
            since <OperatorTime value={window.startedAt} />
          </>
        )}
        <StartedBy userId={window?.startedBy ?? null} />.{" "}
        {PHASE_EFFECT[state.phase]}
      </p>
      {state.estimatedEnd && (
        <p className="text-sm text-muted-foreground">
          Estimated end: <OperatorTime value={state.estimatedEnd} />
        </p>
      )}
    </div>
  );
}
