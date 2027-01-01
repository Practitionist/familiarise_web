import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPageParams } from "@/lib/backoffice/list-paging";
import { readPaymentViews } from "@/lib/backoffice/payment-views-read";
import { reportSentryError } from "@/lib/observability/report";

const QuerySchema = z.object({
  // An account's email may have 320 characters.
  customer: z.string().trim().min(1).max(320).optional(),
  actorUserId: z.string().trim().min(1).max(64).optional(),
});

/** GET /api/admin/payment-views: who of our staff opened whose payments, for administrators only. */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("compliance.manage");
  if (auth.error) return auth.error;
  const params = req.nextUrl.searchParams;
  const query = QuerySchema.safeParse({
    customer: params.get("customer") || undefined,
    actorUserId: params.get("actorUserId") || undefined,
  });
  if (!query.success) {
    return NextResponse.json(
      { error: "Invalid query", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  const { skip, limit } = readPageParams(params);
  try {
    return NextResponse.json(
      await readPaymentViews({ ...query.data, skip, take: limit }),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "admin", op: "payment-views.list" });
    return NextResponse.json(
      { error: "This list could not be loaded.", code: "FAILED" },
      { status: 500 },
    );
  }
}
