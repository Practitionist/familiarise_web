import { NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { Prisma } from "@prisma/client";

/** The Sentry subsystem tag each route family has always reported under. */
const SUBSYSTEM = {
  "consultation plan": "bookings",
  "subscription plan": "plans",
} as const;

/**
 * What a 1:1 plan route's catch ends in once its own refusals have passed: a
 * 404 for a row that is gone (Prisma `P2025`), otherwise one Sentry capture,
 * a log line and a 500. `answerVerb` is the verb of the 500 sentence where it
 * differs from the log's (archiving answers "updating").
 */
export function planRouteFailure(
  error: unknown,
  plan: "consultation plan" | "subscription plan",
  verb: "fetching" | "updating" | "archiving" | "deleting",
  answerVerb: "fetching" | "updating" | "deleting" = verb === "archiving"
    ? "updating"
    : verb,
) {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2025"
  ) {
    return NextResponse.json(
      { error: `${plan[0].toUpperCase()}${plan.slice(1)} not found` },
      { status: 404 },
    );
  }
  Sentry.captureException(
    error instanceof Error ? error : new Error(String(error)),
    { tags: { subsystem: SUBSYSTEM[plan] } },
  );
  console.error(`Error ${verb} ${plan}:`, error);
  return NextResponse.json(
    {
      error: `An error occurred while ${answerVerb} the ${plan}`,
    },
    { status: 500 },
  );
}
