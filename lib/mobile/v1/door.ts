import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/lib/auth-helpers";
import { isBackofficeRole } from "@/lib/auth/operator-session-policy";
import type { Session } from "@/lib/auth";
import { isInvalidUuidInput } from "@/lib/db/pg-errors";
import { invalidIdRefusal } from "@/lib/errors/invalid-id";
import { isRefusal, type Refusal } from "@/lib/errors/refusal";
import { mobileError, type FieldErrors } from "@/lib/mobile/v1/error-response";
import { MOBILE_API_HEADER } from "@/lib/mobile/v1/path";
import {
  MobileRefusal,
  accountSuspended,
  notADoor,
  operatorWebOnly,
  sessionLookupFailed,
  unauthenticated,
} from "@/lib/mobile/v1/refusal";
import { runAsMobileRequest } from "@/lib/mobile/v1/request-scope";
import { reportSentryError } from "@/lib/observability/report";
import { isId } from "@/schemas/common/id";

function refusalAnswer(refusal: Refusal): NextResponse {
  const own = refusal instanceof MobileRefusal ? refusal : null;
  return mobileError({
    status: refusal.httpStatus,
    code: refusal.code,
    message: refusal.userMessage,
    fields: own?.fields,
    retryAfter:
      own?.retryAfter ?? (refusal.httpStatus === 503 ? "2" : undefined),
  });
}

/**
 * One handler of `/api/mobile/v1`. Everything a door throws leaves in the v1
 * error shape, and no exception text ever does.
 */
export function mobileDoor<Context = unknown>(
  door: string,
  handle: (req: NextRequest, context: Context) => Promise<NextResponse>,
) {
  return (req: NextRequest, context: Context): Promise<NextResponse> =>
    runAsMobileRequest(async () => {
      try {
        if (req.headers.get(MOBILE_API_HEADER) !== "1") throw notADoor();
        return await handle(req, context);
      } catch (error) {
        if (isRefusal(error)) return refusalAnswer(error);
        if (isInvalidUuidInput(error)) return refusalAnswer(invalidIdRefusal());
        reportSentryError(error, { subsystem: "mobile-api", op: door });
        return mobileError({
          status: 500,
          code: "INTERNAL_ERROR",
          message: "Something went wrong. Try again in a moment.",
        });
      }
    });
}

/**
 * The person behind a door. Built on `requireApiSession`, because
 * `requireApiAuth` sends staff to two-factor setup first and the app has none.
 */
export async function requireMobileUser(): Promise<Session> {
  const auth = await requireApiSession();
  if (auth.error) {
    if (auth.error.status === 401) throw unauthenticated();
    if (auth.error.status === 403) throw accountSuspended();
    throw sessionLookupFailed();
  }
  if (isBackofficeRole(auth.session.user.role)) throw operatorWebOnly();
  return auth.session;
}

function invalidBody(error: z.ZodError): MobileRefusal {
  const fields: FieldErrors = {};
  for (const issue of error.issues) {
    const field = issue.path.join(".") || "body";
    fields[field] = [...(fields[field] ?? []), issue.message];
  }
  return new MobileRefusal({
    code: "VALIDATION_FAILED",
    httpStatus: 422,
    userMessage: "Check the marked fields.",
    fields,
  });
}

export function parseMobileInput<S extends z.ZodType>(
  schema: S,
  input: unknown,
): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw invalidBody(parsed.error);
  return parsed.data;
}

/** The JSON body, checked. A body that is not JSON is refused like an empty one. */
export async function readMobileBody<S extends z.ZodType>(
  req: NextRequest,
  schema: S,
): Promise<z.output<S>> {
  return parseMobileInput(schema, await req.json().catch(() => null));
}

/** An id from the path or a cursor, refused before any read when it is not one. */
export function requireId(value: string): string {
  if (!isId(value)) throw invalidIdRefusal();
  return value;
}

const NO_STORE = { "Cache-Control": "private, no-store" };

/** A 200 whose body the strict response schema has checked, so no extra field leaves. */
export function mobileJson<S extends z.ZodType>(
  schema: S,
  body: z.input<S>,
): NextResponse {
  return NextResponse.json(schema.parse(body), { headers: NO_STORE });
}

export function mobileEmpty(status: 202 | 204): NextResponse {
  return new NextResponse(null, { status, headers: NO_STORE });
}
