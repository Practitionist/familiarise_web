import { vi } from "vitest";
import type { SchedulingAges } from "@/lib/observability/betterstack-telemetry";

/**
 * Stands in for `@/lib/cron/scheduling-ages` in suites about the other gauges:
 * no scheduling cohort owes anything, and no sweep module is loaded.
 */
export const NO_SCHEDULING_AGES: SchedulingAges = {
  unpaidTrialHolds: 0,
  rescheduleProposals: 0,
  checkoutHolds: 0,
  staleRequests: 0,
  accessRevocations: 0,
  sessionOutcomes: 0,
};

/** Settable per test, so a suite can say which scheduling gauges were read and what they found. */
export const schedulingAgesFound: { current: Partial<SchedulingAges> } = {
  current: NO_SCHEDULING_AGES,
};

export const readSchedulingAges = vi.fn(
  async (_tx: unknown, _now: Date, outOfTime: () => boolean) =>
    outOfTime() ? {} : schedulingAgesFound.current,
);
