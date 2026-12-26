/**
 * The requests behind the Programs and Contracts pages: parsed answers, and a
 * refusal that keeps the server's code so the page can say it in plain words.
 */
import { z } from "zod";

const refusalBody = z
  .object({ error: z.string().optional(), code: z.string().optional() })
  .catch({});

export class RefusalError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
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
    "That place has already ended, so it can’t be changed.",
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
  INVALID_EFFECTIVE_WINDOW: "The end date must be after the start date.",
  FUTURE_START:
    "The new contract must start today or earlier, so that bookings carry on without a break.",
  LICENSE_ECONOMICS_REQUIRED:
    "You pay by licence, so enter the licence fee and how often it is paid.",
};

/** A refusal in plain words; an unknown one is the server's own sentence. */
export function refusalText(error: unknown): string {
  if (error instanceof RefusalError) {
    return (error.code && PLAIN[error.code]) || error.message;
  }
  return "That didn’t go through. Check your connection and try again.";
}

async function refusalOf(res: Response): Promise<RefusalError> {
  const body = refusalBody.parse(await res.json().catch(() => ({})));
  return new RefusalError(
    body.error ?? "That didn’t go through. Please try again.",
    res.status,
    body.code,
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
  method: "POST" | "PATCH" | "DELETE",
  body?: unknown,
): Promise<unknown> {
  const res = await fetch(url, {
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
