import * as Sentry from "@sentry/core";

import { isInvalidUuidInput } from "@/lib/db/pg-errors";

interface RequestFacts {
  transaction?: string;
  tags?: Record<string, unknown>;
}

/** The names Sentry's Next.js wrappers and `onRequestError` give a request; a job process has none. */
const REQUEST_NAME =
  /^(?:[A-Z]+ \/|serverAction\/|\w+(?:\.\w+| Server Component) \(\/)/;

/** Requests whose ids come from a schedule, a vendor or our own rows, never from the caller. */
const UNATTENDED_REQUESTS = [
  /^\w+ \/api\/cleanup\//,
  /^\w+ \/api\/webhooks\//,
  /^\w+ \/api\/stream\/webhooks\b/,
  /^\w+ \/api\/admin\/(?:erasure-requests|system-jobs|webhook-events)\//,
  /^DELETE \/api\/user\/\[id\]/,
];

function isCallerRequest({ transaction, tags }: RequestFacts): boolean {
  // `withCronLock` sets the run id on the isolation scope, wherever the job was started.
  if (!transaction || tags?.job_run_id !== undefined) return false;
  return (
    REQUEST_NAME.test(transaction) &&
    !UNATTENDED_REQUESTS.some((request) => request.test(transaction))
  );
}

/**
 * A malformed id in a request someone sent: their mistake. Anywhere else (a job, a webhook, an
 * erasure, unknown) it is our own value reaching a uuid column, and a fault.
 */
export function isCallersMalformedId(
  error: unknown,
  event: RequestFacts,
): boolean {
  return isInvalidUuidInput(error) && isCallerRequest(event);
}

/** {@link isCallersMalformedId} for the code running now, read from Sentry's scopes. */
export function isCallersMalformedIdNow(error: unknown): boolean {
  if (!isInvalidUuidInput(error)) return false;
  const isolation = Sentry.getIsolationScope().getScopeData();
  const current = Sentry.getCurrentScope().getScopeData();
  return isCallerRequest({
    transaction: current.transactionName ?? isolation.transactionName,
    tags: { ...isolation.tags, ...current.tags },
  });
}
