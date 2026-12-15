/**
 * The cron-lock outcome types, kept in a LEAF module with no imports.
 *
 * `with-cron-lock.ts` imports `lib/redis`, which throws at module load when the
 * Upstash env vars are missing, so a module wanting only an `instanceof` check
 * imports the classes from here. `with-cron-lock.ts` re-exports them, so
 * `instanceof` identity is preserved.
 */

/** Another replica already holds the lock — the run is a clean skip, not a failure. */
export class CronLockHeldError extends Error {
  readonly httpStatus = 409 as const;
  readonly code = "CRON_LOCK_HELD" as const;
  /** The live RUNNING row's id when the holder is known; a unique-index race leaves it null. */
  constructor(
    readonly jobName: string,
    readonly holderRunId: string | null = null,
  ) {
    super(`${jobName} is already running — skipped (cron lock held)`);
    this.name = "CronLockHeldError";
  }
}

/**
 * A fail-closed job refused to run because no Postgres lease is possible.
 *
 * Deliberately NOT a subclass of CronLockHeldError: a job that cannot obtain a
 * lock has not been skipped by a healthy sibling, it has failed, and it must
 * still page.
 */
export class CronLockUnavailableError extends Error {
  readonly code = "CRON_LOCK_UNAVAILABLE" as const;
  constructor(readonly jobName: string) {
    super(
      `${jobName} is fail-closed and requires a Postgres lease, but the lease table is unavailable`,
    );
    this.name = "CronLockUnavailableError";
  }
}

/** The abort reason a run's lease signal carries once another run has taken its lease over. */
export class CronLeaseLostError extends Error {
  readonly code = "CRON_LEASE_LOST" as const;
  constructor(
    readonly jobName: string,
    readonly runId: string,
  ) {
    super(`${jobName} lost its lease (run ${runId}) — stopping`);
    this.name = "CronLeaseLostError";
  }
}
