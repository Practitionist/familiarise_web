import { NextResponse, type NextRequest } from "next/server";

import { sendNotice } from "@/lib/compliance/erasure/notices";
import { keepAccountByLink } from "@/lib/compliance/locked-out-rights";
import { privacyLinkBodySchema } from "@/lib/compliance/privacy-link";
import { reportSentryError } from "@/lib/observability/report";
import {
  applyRateLimit,
  getClientIp,
  privacyLinkLimiter,
} from "@/lib/rate-limit";

const NO_STORE = { "Cache-Control": "no-store" };

/** POST /api/privacy/keep-account — the token mailed to the account's address stops the request it belongs to. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const limited = await applyRateLimit(
      privacyLinkLimiter,
      `keep:${getClientIp(req)}`,
    );
    if (limited) return limited;
    const parsed = privacyLinkBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    const notice = parsed.success
      ? await keepAccountByLink(parsed.data.token)
      : null;
    if (!notice) {
      return NextResponse.json(
        {
          error:
            "This link was already used, or the request is no longer waiting. If you still want to keep the account, reply to our email now.",
          code: "KEEP_LINK_INVALID",
        },
        { status: 400, headers: NO_STORE },
      );
    }
    await sendNotice(notice);
    return NextResponse.json({ kept: true }, { headers: NO_STORE });
  } catch (error) {
    reportSentryError(error, { subsystem: "compliance", op: "keep-account" });
    return NextResponse.json(
      {
        error:
          "We couldn't do that. Please try again, or reply to our email now.",
      },
      { status: 500, headers: NO_STORE },
    );
  }
}
