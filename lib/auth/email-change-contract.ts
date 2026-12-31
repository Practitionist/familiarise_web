/**
 * What the change-of-email doors accept and refuse with. No server import, so
 * the account settings and the undo page share it with the routes.
 */
import { z } from "zod";

import { AUTH_ERROR_COPY } from "@/lib/labels/auth-errors";

export const EMAIL_CHANGE_PATH = "/api/user/email-change";
export const EMAIL_CHANGE_CONFIRM_PATH = "/api/user/email-change/confirm";
export const EMAIL_CHANGE_UNDO_REQUEST_PATH =
  "/api/user/email-change/undo/request";
export const EMAIL_CHANGE_UNDO_PATH = "/api/user/email-change/undo";

const address = z.string().trim().toLowerCase().email().max(320);

export const emailChangeBodySchema = z.object({ email: address });
export const emailChangeConfirmBodySchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});
export const emailChangeUndoBodySchema = z.object({
  token: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[\w-]+$/),
});

/** Each refusal's status and the sentence the page shows. */
export const EMAIL_CHANGE_REFUSALS = {
  STAFF_EMAIL: {
    status: 403,
    error: "The email of a staff account can't be changed here.",
  },
  SSO_MANAGED_EMAIL: {
    status: 403,
    error:
      "An organisation manages sign-in for this account or this address, so the email can't be changed here. Contact support if you need help.",
  },
  EMAIL_UNCHANGED: {
    status: 400,
    error: "That is already the email of this account.",
  },
  INVALID_OTP: { status: 400, error: AUTH_ERROR_COPY.INVALID_OTP.description },
  OTP_EXPIRED: {
    status: 400,
    error: "This code has expired. Ask for a new one.",
  },
  TOO_MANY_ATTEMPTS: {
    status: 400,
    error:
      "Too many wrong codes, so this one no longer works. Ask for a new one.",
  },
  EMAIL_TAKEN: {
    status: 409,
    error: "Another account uses that address, so nothing was changed.",
  },
  UNDO_LINK_INVALID: {
    status: 400,
    error:
      "This link has expired or was already used. Ask for a new one if the change was less than 7 days ago.",
  },
} as const;

/** The undo's answer; the flag is there only when an erasure had already started. */
export const emailChangeUndoneSchema = z.object({
  erasureUnderWay: z.literal(true).optional(),
});

/** The undo worked, but an erasure had already started. */
export const ERASURE_UNDER_WAY =
  "Somebody asked us to erase this account, and that has already started. It can't be stopped, so the account and its data will be erased. Write to support straight away if you did not ask for this.";

export type EmailChangeRefusal = keyof typeof EMAIL_CHANGE_REFUSALS;
