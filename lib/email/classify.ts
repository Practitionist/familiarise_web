/**
 * What a Resend error means for the message, read from its structured `name`
 * and status code. `terminal:<slug>`: no retry can fix it; the slug is the
 * Sentry fingerprint, so a dead key pages once, not per email.
 */
export type ResendErrorClass =
  | "quota_daily"
  | "quota_monthly"
  | "rate_limited"
  | "in_flight"
  | "idempotency_mismatch"
  | `terminal:${string}`
  | "transient";

export type QuotaClass = "quota_daily" | "quota_monthly";

/** A Resend error body as the SDK resolves it; a thrown error never reaches here. */
export interface ResendErrorBody {
  name?: string | null;
  statusCode?: number | null;
  message?: string | null;
}

const NAMED_CLASSES: ReadonlyMap<string, ResendErrorClass> = new Map([
  ["daily_quota_exceeded", "quota_daily"],
  ["monthly_quota_exceeded", "quota_monthly"],
  ["rate_limit_exceeded", "rate_limited"],
  ["concurrent_idempotent_requests", "in_flight"],
  ["invalid_idempotent_request", "idempotency_mismatch"],
  ["application_error", "transient"],
  ["internal_server_error", "transient"],
  ["service_unavailable", "transient"],
  ["dns_lookup_failed", "transient"],
]);

const TERMINAL_NAMES: ReadonlySet<string> = new Set([
  "validation_error",
  "missing_api_key",
  "invalid_api_key",
  "restricted_api_key",
  "suspended_api_key",
  "invalid_permission",
  "invalid_access",
  "invalid_from_address",
  "invalid_idempotency_key",
  "invalid_parameter",
  "invalid_attachment",
  "invalid_region",
  "missing_required_field",
  "missing_required_parameter",
  "not_found",
  "method_not_allowed",
  "security_error",
]);

// Resend names many causes `validation_error`; these keep a dead key, an
// unverified domain and a bad sender on fingerprints of their own.
const VALIDATION_SLUGS: ReadonlyArray<[slug: string, pattern: RegExp]> = [
  ["invalid_api_key", /api key is invalid/i],
  ["domain_not_verified", /domain is not verified/i],
  ["not_verified", /not verified/i],
  ["invalid_from", /invalid `from`/i],
];

function terminalSlug(name: string, message: string): string {
  if (name !== "validation_error") return name;
  const hit = VALIDATION_SLUGS.find(([, pattern]) => pattern.test(message));
  return hit ? hit[0] : name;
}

/** The one classification every send path uses; an unlisted name falls back on its status code. */
export function classifyResendError(error: ResendErrorBody): ResendErrorClass {
  const name = error.name ?? "";
  const named = NAMED_CLASSES.get(name);
  if (named) return named;
  if (TERMINAL_NAMES.has(name)) {
    return `terminal:${terminalSlug(name, error.message ?? "")}`;
  }
  const status = error.statusCode ?? null;
  if (status === 429) return "rate_limited";
  if (isDefiniteRefusal(error)) {
    const slug = name || `http_${status}`;
    return `terminal:${slug}`;
  }
  return "transient";
}

/**
 * Resend answered and refused, so it did not accept the message: any 4xx with
 * a body except a 409, which says a request under the same key came first.
 */
export function isDefiniteRefusal(error: ResendErrorBody): boolean {
  const status = error.statusCode ?? null;
  return status !== null && status >= 400 && status < 500 && status !== 409;
}

export function isQuotaClass(kind: string): kind is QuotaClass {
  return kind === "quota_daily" || kind === "quota_monthly";
}

/** The fingerprint slug of a failure no retry fixes; an idempotency mismatch is still handled as one. */
export function terminalReason(kind: string): string | null {
  if (kind.startsWith("terminal:")) return kind.slice("terminal:".length);
  return kind === "idempotency_mismatch" ? "invalid_idempotent_request" : null;
}

/** `lastError` prefix of a row waiting for the sending quota to reset. */
export const QUOTA_HOLD_PREFIX = "quota:";

/** A monthly refusal does not say when the cycle resets, so the relay asks again after this. */
export const MONTHLY_QUOTA_RETRY_MS = 60 * 60 * 1000;

/** When a quota-refused message may go out: the daily quota resets at 00:00 UTC. */
export function quotaRetryAt(kind: QuotaClass, now: Date): Date {
  if (kind === "quota_monthly") {
    return new Date(now.getTime() + MONTHLY_QUOTA_RETRY_MS);
  }
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

export function isQuotaHold(lastError: string | null): boolean {
  return lastError?.startsWith(QUOTA_HOLD_PREFIX) ?? false;
}

/** `name: message` for a Resend error body, so the name survives into lastError. */
export function resendErrorText(error: {
  name?: string | null;
  message?: string | null;
}): string {
  const message = error.message || "Resend API error";
  return error.name ? `${error.name}: ${message}` : message;
}

// Their body carries a live single-use code or link, so the outbox stores it
// redacted and the relay never replays it; the user requests a fresh one.
export const CREDENTIAL_EMAIL_TYPES: readonly string[] = [
  "EMAIL_VERIFICATION",
  "PASSWORD_RESET",
  "STAFF_INVITE",
];
const CREDENTIAL_EMAIL_TYPE_SET: ReadonlySet<string> = new Set(
  CREDENTIAL_EMAIL_TYPES,
);

export const REDACTED_CREDENTIAL_BODY =
  "[redacted: this email carried a single-use credential]";

/** Subject and body an erased recipient's queued email keeps; the message is never sent. */
export const REDACTED_ERASED_BODY =
  "[redacted: the recipient's account was erased]";

export function carriesCredential(emailType: string): boolean {
  return CREDENTIAL_EMAIL_TYPE_SET.has(emailType);
}
