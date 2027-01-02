import { NextResponse, type NextRequest } from "next/server";

import { objectToMove } from "@/lib/auth/company-address-wait";
import { privacyLinkBodySchema } from "@/lib/compliance/privacy-link";
import { reportSentryError } from "@/lib/observability/report";
import {
  applyRateLimit,
  getClientIp,
  privacyLinkLimiter,
} from "@/lib/rate-limit";

const NO_STORE = { "Cache-Control": "no-store" };

/** POST /api/privacy/keep-address — the token mailed to the account's address stops a move to another one. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const limited = await applyRateLimit(
      privacyLinkLimiter,
      `keep-address:${getClientIp(req)}`,
    );
    if (limited) return limited;
    const parsed = privacyLinkBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    if (!parsed.success || !(await objectToMove(parsed.data.token))) {
      return NextResponse.json(
        {
          error:
            "This link was already used, or the move is no longer waiting. If your account is at risk, reply to our email now.",
          code: "KEEP_ADDRESS_LINK_INVALID",
        },
        { status: 400, headers: NO_STORE },
      );
    }
    return NextResponse.json({ stopped: true }, { headers: NO_STORE });
  } catch (error) {
    reportSentryError(error, { subsystem: "auth", op: "keep-address" });
    return NextResponse.json(
      {
        error:
          "We couldn't do that. Please try again, or reply to our email now.",
      },
      { status: 500, headers: NO_STORE },
    );
  }
}
