import { NextResponse, type NextRequest } from "next/server";

import { takeExportLink } from "@/lib/compliance/locked-out-rights";
import {
  buildPrivacyExport,
  privacyExportFile,
} from "@/lib/compliance/privacy-export";
import { privacyLinkBodySchema } from "@/lib/compliance/privacy-link";
import { reportSentryError } from "@/lib/observability/report";
import {
  applyRateLimit,
  privacyLinkLimiter,
  getClientIp,
} from "@/lib/rate-limit";

const spent = () =>
  NextResponse.json(
    {
      error:
        "This link has expired or was already used. Ask support to send a new one.",
      code: "EXPORT_LINK_INVALID",
    },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );

/** POST /api/privacy/export-link — the single-use token from the email is the key; the file is built now. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const limited = await applyRateLimit(
      privacyLinkLimiter,
      `export:${getClientIp(req)}`,
    );
    if (limited) return limited;
    const parsed = privacyLinkBodySchema.safeParse(
      await req.json().catch(() => null),
    );
    const userId = parsed.success
      ? await takeExportLink(parsed.data.token)
      : null;
    const payload = userId ? await buildPrivacyExport(userId) : null;
    return userId && payload ? privacyExportFile(userId, payload) : spent();
  } catch (error) {
    reportSentryError(error, {
      subsystem: "compliance",
      op: "privacy-export-link",
    });
    return NextResponse.json(
      {
        error:
          "We couldn't prepare your file. Ask support to send you a new link.",
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
