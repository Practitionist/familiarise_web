import { NextResponse } from "next/server";

import { isInvalidUuidInput } from "@/lib/db/pg-errors";
import { invalidIdRefusal } from "@/lib/errors/invalid-id";
import { isRefusal } from "@/lib/errors/refusal";

/** A route's JSON answer to a typed refusal or a malformed id (code, user copy, status); null for any other error. */
export function refusalJson(caught: unknown): NextResponse | null {
  const error = isInvalidUuidInput(caught) ? invalidIdRefusal() : caught;
  if (!isRefusal(error)) return null;
  return NextResponse.json(
    { error: error.userMessage, code: error.code },
    { status: error.httpStatus },
  );
}
