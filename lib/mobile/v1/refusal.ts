import { Refusal, type RefusalInit } from "@/lib/errors/refusal";
import type { FieldErrors } from "@/lib/mobile/v1/error-response";

/** A refusal of a v1 door, with what only that error shape carries. */
export class MobileRefusal extends Refusal {
  readonly fields?: FieldErrors;
  readonly retryAfter?: string | null;

  constructor({
    fields,
    retryAfter,
    ...init
  }: RefusalInit & { fields?: FieldErrors; retryAfter?: string | null }) {
    super(init);
    this.fields = fields;
    this.retryAfter = retryAfter;
  }
}

/** A field error under `VALIDATION_FAILED`, the code the app marks fields by. */
export function fieldRefusal(field: string, message: string): MobileRefusal {
  return new MobileRefusal({
    code: "VALIDATION_FAILED",
    httpStatus: 422,
    userMessage: message,
    fields: { [field]: [message] },
  });
}

export const notADoor = () =>
  new MobileRefusal({
    code: "NOT_FOUND",
    httpStatus: 404,
    userMessage: "This is not available.",
  });

export const unauthenticated = () =>
  new MobileRefusal({
    code: "UNAUTHENTICATED",
    httpStatus: 401,
    userMessage: "Sign in again to continue.",
  });

export const accountSuspended = () =>
  new MobileRefusal({
    code: "ACCOUNT_SUSPENDED",
    httpStatus: 403,
    userMessage:
      "This account is suspended. Contact Familiarise support to ask why.",
  });

export const operatorWebOnly = () =>
  new MobileRefusal({
    code: "OPERATOR_ACCOUNT_WEB_ONLY",
    httpStatus: 403,
    userMessage: "Staff and admin accounts sign in on the web.",
  });

export const sessionLookupFailed = () =>
  new MobileRefusal({
    code: "SESSION_LOOKUP_FAILED",
    httpStatus: 503,
    userMessage: "We couldn't check your sign-in. Try again in a moment.",
    retryAfter: "2",
  });
