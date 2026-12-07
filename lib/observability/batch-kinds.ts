/**
 * The `extra` key under which a batched report lists the failure kinds it
 * carries; the `beforeSend` throttle sends the batch when any kind is new to
 * the process. Its own module so the Sentry initialiser imports no app code.
 */
export const BATCH_KINDS_EXTRA = "failureKinds";

/** A failure's kind: its text without uuids, long hex ids and numbers. */
export function failureKind(text: string): string {
  return text
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "#",
    )
    .replace(/\b[0-9a-f]{8,}\b/gi, "#")
    .replace(/\d+/g, "#");
}
