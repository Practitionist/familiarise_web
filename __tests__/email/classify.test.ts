import {
  classifyResendError,
  isDefiniteRefusal,
  quotaRetryAt,
} from "@/lib/email/classify";

// Every name in Resend's error reference (api-reference/errors), with the
// status it documents; names only the installed SDK's type lists carry null.
const DOCUMENTED: Array<[name: string, status: number | null, kind: string]> = [
  ["invalid_idempotency_key", 400, "terminal:invalid_idempotency_key"],
  ["validation_error", 400, "terminal:validation_error"],
  ["missing_api_key", 401, "terminal:missing_api_key"],
  ["restricted_api_key", 401, "terminal:restricted_api_key"],
  ["invalid_api_key", null, "terminal:invalid_api_key"],
  ["suspended_api_key", 403, "terminal:suspended_api_key"],
  ["invalid_permission", 403, "terminal:invalid_permission"],
  ["invalid_access", null, "terminal:invalid_access"],
  ["invalid_from_address", null, "terminal:invalid_from_address"],
  ["email_above_quota", 403, "terminal:email_above_quota"],
  ["not_found", 404, "terminal:not_found"],
  ["method_not_allowed", 405, "terminal:method_not_allowed"],
  ["concurrent_idempotent_requests", 409, "in_flight"],
  ["invalid_idempotent_request", 409, "idempotency_mismatch"],
  ["forge_not_enabled", 409, "transient"],
  ["resource_in_use", 409, "transient"],
  ["resource_locked", 409, "transient"],
  ["forge_unavailable", 422, "terminal:forge_unavailable"],
  ["invalid_attachment", 422, "terminal:invalid_attachment"],
  ["invalid_parameter", 422, "terminal:invalid_parameter"],
  ["invalid_region", null, "terminal:invalid_region"],
  ["missing_required_field", 422, "terminal:missing_required_field"],
  ["missing_required_parameter", 422, "terminal:missing_required_parameter"],
  ["return_path_unavailable", 422, "terminal:return_path_unavailable"],
  ["security_error", null, "terminal:security_error"],
  ["daily_quota_exceeded", 429, "quota_daily"],
  ["monthly_quota_exceeded", 429, "quota_monthly"],
  ["rate_limit_exceeded", 429, "rate_limited"],
  ["daily_search_quota_exceeded", 429, "rate_limited"],
  ["run_quota_exceeded", 429, "rate_limited"],
  ["application_error", 500, "transient"],
  ["internal_server_error", null, "transient"],
  ["dns_lookup_failed", 503, "transient"],
  ["service_unavailable", 503, "transient"],
  // The SDK's own answer when the host could not be reached.
  ["application_error", null, "transient"],
];

describe("classifyResendError", () => {
  it.each(DOCUMENTED)("%s (%s) is %s", (name, statusCode, kind) => {
    expect(classifyResendError({ name, statusCode, message: name })).toBe(kind);
  });

  it("reads the name, not the text, and keeps the key and domain fingerprints apart", () => {
    const validation = (message: string) =>
      classifyResendError({
        name: "validation_error",
        statusCode: 403,
        message,
      });
    expect(validation("API key is invalid")).toBe("terminal:invalid_api_key");
    expect(validation("The mail.x.com domain is not verified")).toBe(
      "terminal:domain_not_verified",
    );
    expect(
      classifyResendError({
        name: "application_error",
        statusCode: 500,
        message: "daily_quota_exceeded",
      }),
    ).toBe("transient");
  });

  it("treats a 4xx without a 409 as a definite refusal, and nothing else", () => {
    const definite = (statusCode: number | null) =>
      isDefiniteRefusal({ name: "x", statusCode });
    expect([400, 422, 429].map(definite)).toEqual([true, true, true]);
    expect([409, 500, 503, null].map(definite)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("quotaRetryAt", () => {
  it("holds a daily refusal until the next 00:00 UTC and a monthly one for an hour", () => {
    const now = new Date("2026-12-31T18:45:00Z");
    expect(quotaRetryAt("quota_daily", now).toISOString()).toBe(
      "2027-01-01T00:00:00.000Z",
    );
    expect(quotaRetryAt("quota_monthly", now).toISOString()).toBe(
      "2026-12-31T19:45:00.000Z",
    );
  });
});
