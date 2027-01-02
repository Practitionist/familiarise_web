import { NextResponse, type NextRequest } from "next/server";
import { getSession } from "@/lib/auth-server";
import { readPersonalEarningsPage } from "@/lib/data/expert-earnings-history";
import { reportSentryError } from "@/lib/observability/report";
import { earningsHistoryQuerySchema } from "@/schemas/expert-earnings";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/** GET /api/expert/earnings/history — the signed-in expert's own earnings in one bucket, older than a cursor. */
export async function GET(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const expertProfileId = session.user.expertProfileId;
    if (!expertProfileId) {
      return NextResponse.json(
        { error: "Expert profile not found" },
        { status: 404 },
      );
    }
    const query = earningsHistoryQuerySchema.safeParse(
      Object.fromEntries(req.nextUrl.searchParams),
    );
    if (!query.success) {
      return NextResponse.json(
        { error: "Invalid query parameters" },
        { status: 400 },
      );
    }
    const { bucket, createdAt, id, limit } = query.data;
    return NextResponse.json(
      withAmountCurrency(
        await readPersonalEarningsPage(
          expertProfileId,
          { bucket },
          { createdAt, id },
          limit,
        ),
      ),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "expert",
      op: "earnings-history",
    });
    return NextResponse.json(
      { error: "Failed to fetch earnings" },
      { status: 500 },
    );
  }
}
