import { NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/auth-server";
import { reportSentryError } from "@/lib/observability/report";
import { readBuyerClashes } from "@/lib/payments/checkout/buyer-clashes";
import { applyRateLimit, checkoutContextLimiter } from "@/lib/rate-limit";
import { checkoutSchema } from "@/schemas/checkout";

/** The signed-in buyer's own sessions over the time on sale, for the checkout page to show before they confirm. */
export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const rl = await applyRateLimit(checkoutContextLimiter, session.user.id);
  if (rl) return rl;
  const parsed = checkoutSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: "A checkout item is required" },
      { status: 400 },
    );
  }
  try {
    return NextResponse.json(
      { clashes: await readBuyerClashes(session.user.id, parsed.data) },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "checkout", op: "buyer-clashes" });
    return NextResponse.json(
      { error: "Failed to read your calendar" },
      { status: 500 },
    );
  }
}
