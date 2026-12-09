/** The money checks the console runs one bounded batch of, each under the name its job's run rows carry. */
export const RECONCILE_JOBS = {
  ledgers: { lockName: "reconcile-ledgers" },
  refunds: { lockName: "reconcile-pending-refunds" },
  "payment-status": { lockName: "reconcile-payment-status" },
  earnings: { lockName: "sync-payment-earnings" },
} as const;

export type ReconcileJob = keyof typeof RECONCILE_JOBS;

export function isReconcileJob(v: string): v is ReconcileJob {
  return Object.hasOwn(RECONCILE_JOBS, v);
}
