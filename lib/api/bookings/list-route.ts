import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { readJsonBody } from "@/lib/api/parse";
import { requireApiAuth } from "@/lib/auth-helpers";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";

/** The `meta` of a paged list answer. */
export function pageMeta(total: number, page: number, limit: number) {
  return { total, page, limit, totalPages: Math.ceil(total / limit) };
}

/** The 500 a booking list route's catch answers: one Sentry capture, a log line, and a sentence naming the list. */
export function bookingListFailure(
  error: unknown,
  noun: "consultations" | "subscriptions",
) {
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    { tags: { subsystem: "bookings" } },
  );
  console.error(`Error fetching ${noun}:`, error);
  return NextResponse.json(
    { error: `An error occurred while fetching ${noun}` },
    { status: 500 },
  );
}

/**
 * Opens an event mutation: the caller is signed in, within the event mutation
 * limit, and sent a JSON body. On refusal `response` is the 401/429/400 the
 * route returns as is.
 */
export async function openEventMutation(request: NextRequest) {
  const authResult = await requireApiAuth();
  if (authResult.error) {
    return { ok: false as const, response: authResult.error };
  }
  const { session } = authResult;

  const limited = await applyRateLimit(eventMutationLimiter, session.user.id);
  if (limited) return { ok: false as const, response: limited };

  const read = await readJsonBody(request);
  if (read.error) return { ok: false as const, response: read.error };
  return { ok: true as const, session, body: read.body };
}

/** What a request's detail answer carries beside its plan: the buyer with contact details, and the appointment with its sessions and payment. */
export const REQUEST_WITH_BUYER_AND_APPOINTMENT = {
  requestedBy: {
    include: {
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          image: true,
          role: true,
          phone: true,
        },
      },
    },
  },
  appointment: {
    include: {
      occurrences: true,
      payments: {
        select: {
          id: true,
          paymentStatus: true,
          amountPaise: true,
          currency: true,
        },
      },
    },
  },
} as const;
