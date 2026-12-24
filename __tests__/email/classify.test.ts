import { describe, expect, it } from "vitest";
import {
  classifyResendError,
  isDefiniteRefusal,
  terminalReason,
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
  // An unnamed 409 is final and goes to staff; only the two idempotency 409s are named.
  ["forge_not_enabled", 409, "terminal:forge_not_enabled"],
  ["resource_in_use", 409, "terminal:resource_in_use"],
  ["resource_locked", 409, "terminal:resource_locked"],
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
  // Not send errors; an unnamed 429 pauses sending and still counts an attempt.
  ["daily_search_quota_exceeded", 429, "unknown_rate_limit"],
  ["run_quota_exceeded", 429, "unknown_rate_limit"],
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

describe("an unknown 4xx", () => {
  it("is a pause for a 429 and final for a 409 or any other 4xx", () => {
    const of = (statusCode: number) =>
      classifyResendError({ name: "", statusCode, message: "" });
    expect([429, 409, 403, 451].map(of)).toEqual([
      "unknown_rate_limit",
      "terminal:http_409",
      "terminal:http_403",
      "terminal:http_451",
    ]);
  });
});

describe("terminalReason", () => {
  it("names only a final refusal; an idempotency mismatch is a review case", () => {
    expect(terminalReason("terminal:invalid_api_key")).toBe("invalid_api_key");
    expect(terminalReason("idempotency_mismatch")).toBeNull();
  });
});
