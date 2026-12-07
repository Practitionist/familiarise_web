/**
 * The `extra` key under which a batched report lists the failure kinds it
 * carries; the `beforeSend` throttle sends the batch when any kind is new to
 * the process. Its own module so the Sentry initialiser imports no app code.
 */
export const BATCH_KINDS_EXTRA = "failureKinds";
