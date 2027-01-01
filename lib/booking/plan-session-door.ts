/**
 * The POST shape shared by the two doors that release one plan session back to
 * the plan (the learner's return, the expert's drop): sign-in, rate limit,
 * `Idempotency-Key` replay, a strict zod body, and one refusal mapping.
 */
import { NextRequest, NextResponse } from "next/server";
import type { z } from "zod";

import { requireApiAuth } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";
import { applyRateLimit, eventMutationLimiter } from "@/lib/rate-limit";
import { withIdempotency } from "@/lib/api/idempotency";
import { reportSentryError } from "@/lib/observability/report";
import {
  AppointmentBusyError,
  BookingLockUnavailableError,
} from "@/utils/appointmentlock";
import { idSchema } from "@/schemas/common/id";
import { BookingRuleError } from "./booking-rule-error";
import { bookingRuleResponse } from "./booking-rule-response";
import { knowsBooking } from "./knows-booking";
import {
  PlanSessionForbiddenError,
  SessionReturnNotFoundError,
} from "./session-return";

type RouteContext = {
  params: Promise<{ appointmentId: string; occurrenceId: string }>;
};

interface PlanSessionActor {
  id: string;
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
}

function refusalResponse(error: unknown): NextResponse | null {
  if (error instanceof BookingRuleError) return bookingRuleResponse(error);
  if (error instanceof PlanSessionForbiddenError) {
    return NextResponse.json({ error: error.message }, { status: 403 });
  }
  if (error instanceof SessionReturnNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 });
  }
  if (
    error instanceof BookingLockUnavailableError ||
    error instanceof AppointmentBusyError
  ) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.httpStatus },
    );
  }
  return null;
}

export function planSessionDoor<S extends z.ZodTypeAny>(door: {
  /** The idempotency scope and the Sentry op. */
  op: string;
  schema: S;
  act: (args: {
    appointmentId: string;
    occurrenceId: string;
    actor: PlanSessionActor;
    body: z.infer<S>;
  }) => Promise<unknown>;
}) {
  return async function POST(request: NextRequest, { params }: RouteContext) {
    const auth = await requireApiAuth();
    if (auth.error) return auth.error;
    const { session } = auth;
    const limited = await applyRateLimit(eventMutationLimiter, session.user.id);
    if (limited) return limited;
    const { appointmentId, occurrenceId: rawOccurrenceId } = await params;
    // The occurrence id reaches a native uuid column; a malformed one is the caller's 400, never a 500.
    const occurrence = idSchema.safeParse(rawOccurrenceId);
    if (!occurrence.success) {
      return NextResponse.json(
        { error: "Session not found", details: occurrence.error.flatten() },
        { status: 400 },
      );
    }
    const occurrenceId = occurrence.data;

    return await withIdempotency(
      request,
      {
        scope: `booking.${door.op}:${appointmentId}:${occurrenceId}`,
        userId: session.user.id,
        // A second run finds the session no longer scheduled and refuses.
        rerunSafe: true,
      },
      async (raw) => {
        const parsed = door.schema.safeParse(raw ?? {});
        if (!parsed.success) {
          return NextResponse.json(
            { error: "Invalid request", details: parsed.error.flatten() },
            { status: 400 },
          );
        }
        try {
          const result = await door.act({
            appointmentId,
            occurrenceId,
            actor: session.user,
            body: parsed.data,
          });
          return NextResponse.json(result);
        } catch (error) {
          const refused = refusalResponse(
            error instanceof PlanSessionForbiddenError &&
              !(await knowsBooking(prisma, session.user.id, appointmentId))
              ? new SessionReturnNotFoundError()
              : error,
          );
          if (refused) return refused;
          reportSentryError(error, {
            subsystem: "bookings",
            op: door.op,
            extra: { appointmentId, occurrenceId },
          });
          return NextResponse.json(
            { error: "Something went wrong — please try again." },
            { status: 500 },
          );
        }
      },
    );
  };
}
