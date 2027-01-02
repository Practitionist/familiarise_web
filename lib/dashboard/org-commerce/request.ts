/**
 * The requests behind the organisation's pages: parsed answers, and a refusal that keeps the server's code so the page can say it in plain words.
 */
import { z } from "zod";

import { fetchWithReauth } from "@/lib/auth/reauth-client";
import {
  FundingBlockerSchema,
  type FundingBlocker,
} from "@/lib/enterprise/funding-blockers";
import { ORG_ERROR_COPY } from "@/lib/labels/org-errors";

const refusalBody = z
  .object({
    error: z.string().optional(),
    message: z.string().optional(),
    code: z.string().optional(),
    blockers: z.array(FundingBlockerSchema).optional().catch(undefined),
  })
  .catch({});

/** Some routes put the code where the sentence goes; it must never reach the page. */
const isCode = (text: string) => /^[A-Z][A-Z0-9_]+$/.test(text);

export class RefusalError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    /** What keeps the organisation on its way of paying, when that is why. */
    readonly blockers: FundingBlocker[] = [],
    /** The whole answer, for a page that reads more of it. */
    readonly body?: unknown,
  ) {
    super(message);
    this.name = "RefusalError";
  }
}

/** The server's refusals by code, in the words the pages use. */
const PLAIN: Record<string, string> = {
  PROGRAM_CONFIG_LOCKED:
    "People are already on this program, so only its name can change. Use “Change what it gives” to start new rules.",
  PROGRAM_ALREADY_CLOSED: "This program has already ended.",
  PROGRAM_COVERAGE_OVERLAP:
    "Another program on this contract already covers some of this.",
  UNREACHABLE_FUNDING_PATH:
    "A program like this can’t be paid for the way your organisation pays.",
  OVERAGE_BREAKER_REQUIRED: "Set the most that can be paid for extra sessions.",
  INVALID_OVERAGE_CONFIG:
    "The settings for extra sessions don’t fit together. With a limit on sessions, set the most that can be paid; with no limit, choose “Stop there”.",
  ASSIGNMENT_OVERLAP:
    "Someone you chose already has a place on this program for some of those days.",
  ASSIGNMENT_NOT_ACTIVE:
    "That place has already ended. To bring someone back, add them again from a different start date.",
  ASSIGNMENT_NOT_LIVE: "That place has ended, so its dates can’t change.",
  SEAT_PERIOD_REQUIRES_MAINTAINER:
    "Only an owner or maintainer can change these dates.",
  SPONSOR_SELF: "You can’t add yourself to a program.",
  SPONSOR_SEAT_ROLE: "Only members who learn can be on a program.",
  MEMBERSHIP_NOT_ACTIVE:
    "Someone you chose is no longer an active member of the organisation.",
  MEMBERSHIP_FOREIGN: "Someone you chose isn’t a member of this organisation.",
  ORG_NOT_VERIFIED:
    "This organisation can’t make changes until it is verified and active.",
  CONTRACT_NOT_ACTIVE: "Only a contract in force can be renewed or changed.",
  CONTRACT_ALREADY_SUPERSEDED: "This contract has already been replaced.",
  CONTRACT_TERMS_LOCKED:
    "This contract is signed or in use, so only automatic renewal can change.",
  CONTRACT_HAS_OUTSTANDING_INVOICES:
    "An invoice under this contract isn’t paid yet. Pay it, then end the contract.",
  PO_REQUIRED:
    "Your organisation needs an active purchase order on every signed contract. Choose one.",
  PO_NOT_ACTIVE:
    "That purchase order is closed or has expired. Choose another one.",
  NO_SUBSCRIPTION_TO_REPRICE:
    "This contract has no licence fee to change. Leave the fee empty.",
  LICENCE_BILL_CHANGED:
    "The amount for the days already used has just changed. Check the new amount, then confirm again.",
  INVALID_EFFECTIVE_WINDOW: "The end date must be after the start date.",
  FUTURE_START:
    "The new contract must start today or earlier, so that bookings carry on without a break.",
  FUNDING_SOURCE_CHANGED:
    "How the organisation pays has just changed. Reload the page and check the terms.",
  BILLING_ACCOUNT_CONFLICT:
    "Someone else just changed this. Reload the page and check it before you try again.",
  VERSION_CONFLICT:
    "Someone else saved these settings after you opened the page. Reload it to see their changes, then make yours again.",
  NOTHING_OUTSTANDING: "There’s nothing left to pay on this invoice.",
  INVOICE_ALREADY_PAID: "This invoice is already paid. Reload the page.",
  INVOICE_STATE_CHANGED:
    "This invoice has just changed. Reload the page and look again before you pay.",
  PAYMENT_IN_PROGRESS:
    "A payment for this invoice is still being confirmed. Wait a few minutes and don’t pay again.",
  ORDER_UNCONFIRMED:
    "We couldn’t start the payment, and nothing was taken. Try again in a minute.",
  ORDER_STATUS_UNCONFIRMED:
    "We couldn’t check an earlier payment for this invoice. Try again in a few minutes, or ask us about it.",
  ORDER_IDENTITY_MISMATCH:
    "This invoice’s payment needs our help. Ask us about it, and don’t pay again.",
  PAYMENT_RECOVERY_UNCONFIRMED:
    "We’re still confirming your payment. Wait a few minutes and don’t pay again.",
  PAYMENT_CAPTURE_UNCONFIRMED:
    "We’re still confirming your payment. Wait a few minutes and don’t pay again.",
  PAYMENT_CAPTURE_REQUIRES_REVIEW:
    "We have your payment, and someone here has to match it to this invoice. Don’t pay again.",
  ORG_SUSPENDED:
    "This organisation is suspended, so it can’t pay from here. Ask us about it.",
  FIELD_RBAC_FORBIDDEN: "Your role can’t change this. Ask an owner to do it.",
  EXPORT_EXPIRED: "That file is gone. Ask for a new one.",
  EXPORT_NOT_READY: "That file isn’t ready yet. We email you when it is.",
  EXPORT_UNAVAILABLE: "We can’t get that file right now. Try again later.",
  EXPORT_KIND_FORBIDDEN: "Your role can’t ask for this file.",
  SSO_ENCRYPTION_KEY_MISSING:
    "We can’t add a sign-in service right now. Ask us in Help & support and we’ll fix it.",
  SSO_NOT_PROVEN:
    "An owner has to sign in with the service once before you can turn this on.",
  WEBHOOK_MEMBER_EVENTS_OWNER_ONLY:
    "This hears about members, so only an owner can change it.",
  CANCELLATION_POLICY_VERSION_CONFLICT:
    "Someone else just published new rules. Reload the page to see them, then make yours again.",
  LICENSE_ECONOMICS_REQUIRED:
    "You pay by licence, so enter the licence fee and how often it is paid.",
};

/** A refusal in plain words; an unknown one is the server's own sentence. */
export function refusalText(error: unknown): string {
  if (error instanceof RefusalError) {
    const { code } = error;
    return (code && (PLAIN[code] ?? ORG_ERROR_COPY[code])) || error.message;
  }
  return "That didn’t go through. Check your connection and try again.";
}

async function refusalOf(res: Response): Promise<RefusalError> {
  const answer: unknown = await res.json().catch(() => ({}));
  const body = refusalBody.parse(answer);
  const raw = body.error && isCode(body.error) ? body.error : undefined;
  return new RefusalError(
    (raw ? body.message : body.error) ??
      "That didn’t go through. Please try again.",
    res.status,
    body.code ?? raw,
    body.blockers,
    answer,
  );
}

export async function getJson<S extends z.ZodTypeAny>(
  url: string,
  schema: S,
): Promise<z.output<S>> {
  const res = await fetch(url);
  if (!res.ok) throw await refusalOf(res);
  return schema.parse(await res.json());
}

export async function sendJson(
  url: string,
  /** GET only for a read that asks for a fresh sign-in. */
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  body?: unknown,
): Promise<unknown> {
  const res = await fetchWithReauth(url, {
    method,
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  if (!res.ok) throw await refusalOf(res);
  return res.status === 204 ? null : res.json().catch(() => null);
}

export const orgApi = (orgId: string, path: string) =>
  `/api/organizations/${orgId}/${path}`;
