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

/** Settable per test, so a suite can say what the scheduling reads found; null is an unfinished sample. */
export const schedulingAgesFound: { current: SchedulingAges | null } = {
  current: NO_SCHEDULING_AGES,
};

export const readSchedulingAges = jest.fn(
  async (_tx: unknown, _now: Date, outOfTime: () => boolean) =>
    outOfTime() ? null : schedulingAgesFound.current,
);
