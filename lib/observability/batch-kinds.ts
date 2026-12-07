/**
 * The `extra` key under which a batched report lists the failure kinds it
 * carries; the `beforeSend` throttle sends the batch when any kind is new to
 * the process. Its own module so the Sentry initialiser imports no app code.
 */
export const BATCH_KINDS_EXTRA = "failureKinds";

/** Tag on an event its sender already ran through the error budget, so `beforeSend` does not charge it twice. */
export const BUDGET_ADMITTED_TAG = "budget_admitted";

/**
 * A failure's kind: its text without uuids, long hex ids and numbers. An
 * HTTP error status (400 to 599) is kept, so a 503 and a 401 are two kinds.
 */
export function failureKind(text: string): string {
  return text
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "#",
    )
    .replace(/\b[0-9a-f]{8,}\b/gi, "#")
    .replace(/\d+/g, (digits) => (/^[45]\d\d$/.test(digits) ? digits : "#"));
}
