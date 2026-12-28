import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { LibraryTimeline } from "@/lib/library/library-query";

export type RunPhase = NonNullable<LibraryTimeline["phase"]>;

const RUN_PHASE = {
  not_started: { label: "Not started", tone: "info" },
  running: { label: "Running", tone: "success" },
  finished: { label: "Finished", tone: "neutral" },
} as const;

/** Tells past and current batches of one class apart at a glance. */
export function RunPhaseBadge({ phase }: Readonly<{ phase: RunPhase }>) {
  return <StatusBadge {...RUN_PHASE[phase]} withDot size="sm" />;
}
