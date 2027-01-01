import { NextResponse } from "next/server";
import {
  EMAIL_CHANGE_REFUSALS,
  type EmailChangeRefusal,
} from "@/lib/auth/email-change-contract";
import { sendingStoppedError } from "@/lib/auth/sending-stop-policy";
import { reportSentryError } from "@/lib/observability/report";

const NO_STORE = { "Cache-Control": "no-store" };

export function badRequest(error: string): NextResponse {
  return NextResponse.json({ error, code: "INVALID_BODY" }, { status: 400 });
}

/** The answer of a change-of-email door: done, or why not. */
export function emailChangeAnswer(
  refusal: EmailChangeRefusal | null,
  done: { erasureUnderWay?: true } = {},
): NextResponse {
  if (!refusal) {
    return NextResponse.json({ status: true, ...done }, { headers: NO_STORE });
  }
  const { status, error } = EMAIL_CHANGE_REFUSALS[refusal];
  return NextResponse.json(
    { error, code: refusal },
    { status, headers: NO_STORE },
  );
}

/** Refuses a door that promises mail while no mail can be sent; the same for every address. */
export async function sendingStoppedAnswer(): Promise<NextResponse | null> {
  const stopped = await sendingStoppedError();
  if (!stopped) return null;
  return NextResponse.json(
    { ...stopped.body, error: stopped.message },
    { status: stopped.statusCode },
  );
}

export function emailChangeFailed(error: unknown, op: string): NextResponse {
  reportSentryError(error, { subsystem: "auth", op });
  return NextResponse.json(
    {
      error: "We couldn't do that, and nothing was changed. Please try again.",
    },
    { status: 500 },
  );
}
