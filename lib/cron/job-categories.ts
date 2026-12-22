/** Client-safe: the job categories and the console's job row, with no registry import. */
export const JOB_CATEGORIES = [
  "Payments",
  "Refunds",
  "Disputes",
  "Earnings",
  "Payouts",
  "Billing",
  "Compliance",
  "Appointments",
  "Messaging",
  "Recordings",
  "Support",
  "Reconciliation",
  "Alerts",
  "Cleanup",
] as const;
export type JobCategory = (typeof JOB_CATEGORIES)[number];

/** One registry job as a row of System health; built on the server. */
export interface SystemJobRow {
  /** The registry slug, which is what the Run route accepts. */
  id: string;
  /** The name the job's run rows carry. */
  jobName: string;
  title: string;
  /** What the job does for the business; null when the registry has no sentence for it. */
  operatorDescription: string | null;
  /** The schedule window in IST, as operators read every time. */
  schedule: string;
  /** The same window in UTC, the zone the schedule catalog defines it in. */
  scheduleUtc: string;
  /** The typed phrase a manual run asks for, or null when a reason is enough. */
  confirmPhrase: string | null;
  /** Why Run is disabled right now, or null when it is available. */
  runBlocked: string | null;
}
