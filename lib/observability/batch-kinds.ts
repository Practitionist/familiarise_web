/**
 * The `extra` key under which a batched report lists the failure kinds it
 * carries; the `beforeSend` throttle sends the batch when any kind is new to
 * the process. Its own module so the Sentry initialiser imports no app code.
 */
export const BATCH_KINDS_EXTRA = "failureKinds";

/** Tag on an event its sender already ran through the error budget, so `beforeSend` does not charge it twice. */
export const BUDGET_ADMITTED_TAG = "budget_admitted";

/** Trimmed text right before a number that marks it as an HTTP status: `status`, `statusCode` (also as a JSON key), `HTTP` or `failed:`. */
const STATUS_LEAD = /(?:(?:status ?code|status|http)"? ?[:=(]?|failed ?:)$/i;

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
    STATUS_LEAD.test(text.slice(Math.max(0, offset - 16), offset).trimEnd())
  );
}

/**
 * A failure's kind: its text without uuids, long hex ids and numbers. An
 * explicit HTTP error status (a leading `503`, `statusCode: 401`, `HTTP 502`,
 * `GET failed: 503`) is kept, so a 503 and a 401 are two kinds; `401ms` is not.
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

/** The HTTP error status a gateway error carries as `statusCode` or `status`, on itself or a wrapped `error`, `originalError` or `cause`. */
export function errorHttpStatus(error: unknown): number | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    if (!current || typeof current !== "object") return undefined;
    const fields = current as Record<string, unknown>;
    const status = fields.statusCode ?? fields.status;
    if (typeof status === "number" && status >= 400 && status <= 599) {
      return status;
    }
    current = fields.originalError ?? fields.cause ?? fields.error;
  }
  return undefined;
}
