import { MANUAL_RUN_WORDS } from "@/lib/backoffice/manual-run-words";

/** The money checks the console runs one bounded batch of: the name each job's run rows carry, and its registry slug. */
export const RECONCILE_JOBS = {
  ledgers: { lockName: "reconcile-ledgers", slug: "reconcile-ledgers" },
  refunds: { lockName: "reconcile-pending-refunds", slug: "reconcile-refunds" },
  "payment-status": {
    lockName: "reconcile-payment-status",
    slug: "reconcile-payment-status",
  },
  earnings: {
    lockName: "sync-payment-earnings",
    slug: "sync-payment-earnings",
  },
} as const;

export type ReconcileJob = keyof typeof RECONCILE_JOBS;

export function isReconcileJob(v: string): v is ReconcileJob {
  return Object.hasOwn(RECONCILE_JOBS, v);
}

/** The word a check asks for is its job's own: one batch does the same work as a run. */
export const reconcileCheckWord = (job: ReconcileJob) =>
  MANUAL_RUN_WORDS[RECONCILE_JOBS[job].slug];
