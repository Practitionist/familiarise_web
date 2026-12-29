import { NextResponse } from "next/server";
import { newId } from "@/lib/ids/new-id";

export type FieldErrors = Record<string, string[]>;

type MobileErrorInit = {
  status: number;
  code: string;
  message: string;
  fields?: FieldErrors;
  /** Seconds; sent as `Retry-After`. */
  retryAfter?: string | null;
};

/** The one error shape of `/api/mobile/v1`. Edge-safe: middleware answers with it too. */
export function mobileError({
  status,
  code,
  message,
  fields,
  retryAfter,
}: MobileErrorInit): NextResponse {
  const requestId = newId();
  console.warn(`[mobile-v1] ${status} ${code} request ${requestId}`);
  return NextResponse.json(
    { error: { code, message, ...(fields ? { fields } : {}) }, requestId },
    {
      status,
      headers: {
        "Cache-Control": "private, no-store",
        ...(retryAfter ? { "Retry-After": retryAfter } : {}),
      },
    },
  );
}
