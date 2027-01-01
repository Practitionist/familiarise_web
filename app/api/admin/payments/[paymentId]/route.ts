import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import { malformedIdResponse } from "@/lib/api/parse";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readPaymentDetail } from "@/lib/backoffice/payment-detail-read";
import { logPaymentView, paymentViewOf } from "@/lib/backoffice/payment-views";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

interface RouteParams {
  params: Promise<{
    paymentId: string;
  }>;
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const auth = await requireBackofficeSurface("payments.read");
    if (auth.error) return auth.error;

    const resolvedParams = await params;
    const malformed = malformedIdResponse(resolvedParams.paymentId);
    if (malformed) return malformed;

    const payment = await readPaymentDetail(resolvedParams.paymentId);
    if (!payment) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }
    logPaymentView({
      ...paymentViewOf(req.headers),
      actorUserId: auth.session.user.id,
      screen: "payment",
      customerUserIds: [payment.user.id],
    });
    return NextResponse.json(withAmountCurrency(payment));
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "admin" } },
    );
    console.error("Admin payment details error:", error);
    return NextResponse.json(
      { error: "Failed to fetch payment details" },
      { status: 500 },
    );
  }
}
