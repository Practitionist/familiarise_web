"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { Panel } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { OperatorTime } from "@/lib/time/operator-time";
import type { Tone } from "@/lib/ui/tone";

import { OFFLINE_EFFECT, PAUSED_EFFECT } from "./ChangeSiteDialog";
import {
  activeWindow,
  type MaintenancePhase,
  type MaintenanceState,
  type MaintenanceWindow,
} from "./maintenance-schemas";

const PHASE_WORDS: Record<
  MaintenancePhase,
  { title: string; effect: string; badge: { label: string; tone: Tone } }
> = {
  OFF: {
    title: "The site is open",
    effect: "People can use everything.",
    badge: { label: "Open", tone: "success" },
  },
  DEGRADED: {
    title: "Booking and payments are paused",
    effect: PAUSED_EFFECT,
    badge: { label: "Paused", tone: "warning" },
  },
  OFFLINE: {
    title: "The site is offline",
    effect: OFFLINE_EFFECT,
    badge: { label: "Offline", tone: "critical" },
  },
};

/** Who started the window: the viewer, or a link to the other operator's account. */
function StartedBy({ userId }: Readonly<{ userId: string | null }>) {
  const { viewerId, basePath } = useBackofficeCapability();
  if (!userId) return null;
  if (userId === viewerId) return <>, by you</>;
  return (
    <>
      , by{" "}
      <Link
        href={`${basePath}/users/${encodeURIComponent(userId)}`}
        className="underline underline-offset-4"
      >
        another admin
      </Link>
    </>
  );
}

/** The page's first line: whether the site is open, or since when and by whom it is not, with what can be done. */
export function MaintenanceStateLine({
  state,
  history,
  actions,
}: Readonly<{
  state: MaintenanceState;
  history: readonly MaintenanceWindow[];
  actions: ReactNode;
}>) {
  const words = PHASE_WORDS[state.phase];
  const window = state.phase === "OFF" ? undefined : activeWindow(history);
  return (
    <Panel>
      <div className="space-y-4 p-4 sm:p-5">
        <output className="block space-y-1">
          <span className="flex flex-wrap items-center gap-2 text-lg font-semibold">
            {words.title}
            <StatusBadge {...words.badge} />
          </span>
          <span className="block text-sm text-muted-foreground">
            {words.effect}
          </span>
          {window?.startedAt && (
            <span className="block text-sm text-muted-foreground">
              Since <OperatorTime value={window.startedAt} />
              <StartedBy userId={window.startedBy} />.
              {state.estimatedEnd && (
                <>
                  {" "}
                  Should be over by <OperatorTime value={state.estimatedEnd} />.
                </>
              )}
            </span>
          )}
          {state.phase !== "OFF" && state.reason && (
            <span className="block text-sm">People read: “{state.reason}”</span>
          )}
        </output>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>
    </Panel>
  );
}
