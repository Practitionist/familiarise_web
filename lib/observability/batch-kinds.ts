/**
 * The `extra` key under which a batched report lists the failure kinds it
 * carries; the `beforeSend` throttle sends the batch when any kind is new to
 * the process. Its own module so the Sentry initialiser imports no app code.
 */
export const BATCH_KINDS_EXTRA = "failureKinds";

/** Tag on an event its sender already ran through the error budget, so `beforeSend` does not charge it twice. */
export const BUDGET_ADMITTED_TAG = "budget_admitted";

/** Text right before a number that marks it as an HTTP status: `status`, `statusCode`, `status code` or `HTTP`, with an optional `:`, `=` or `(`. */
const STATUS_LEAD = /(?:status\s*code|status|http)\s*[:=(]?\s*$/i;

/** True when the digits at `offset` are an explicit HTTP error status, not a duration or a count. */
function isExplicitStatus(
  digits: string,
  offset: number,
  text: string,
): boolean {
  if (!/^[45]\d\d$/.test(digits)) return false;
  if (/^[a-z%]/i.test(text.slice(offset + digits.length))) return false;
  return (
    offset === 0 ||
    STATUS_LEAD.test(text.slice(Math.max(0, offset - 16), offset))
  );
}

/**
 * A failure's kind: its text without uuids, long hex ids and numbers. An
 * explicit HTTP error status (a leading `503`, `statusCode: 401`, `HTTP 502`)
 * is kept, so a 503 and a 401 are two kinds; a duration such as `401ms` is not.
 */
export function failureKind(text: string): string {
  return text
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "#",
    )
    .replace(/\b[0-9a-f]{8,}\b/gi, "#")
    .replace(/\d+/g, (digits: string, offset: number, all: string) =>
      isExplicitStatus(digits, offset, all) ? digits : "#",
    );
}
