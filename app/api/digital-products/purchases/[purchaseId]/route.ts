/** GET /api/digital-products/purchases/[purchaseId] — the buyer polls this after checkout. */
import { NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { requireApiAuth } from "@/lib/auth-helpers";
import { withSettlementCurrency } from "@/lib/payments/settlement-currency";
import { buyerPurchaseStatus } from "@/lib/digital-products/purchase-status";

type RouteParams = { params: Promise<{ purchaseId: string }> };

export async function GET(_request: Request, { params }: RouteParams) {
  const auth = await requireApiAuth();
  if (auth.error) return auth.error;
  const { purchaseId } = await params;
  const purchase = await prisma.digitalProductPurchase.findFirst({
    where: { id: purchaseId, buyerId: auth.session.user.id },
    select: {
      id: true,
      productId: true,
      status: true,
      amountPaise: true,
      firstDownloadedAt: true,
      createdAt: true,
      gatewayOrderId: true,
    },
  });
  if (!purchase) {
    return NextResponse.json({ error: "Purchase not found" }, { status: 404 });
  }
  const { gatewayOrderId: _orderId, ...rest } = purchase;
  return NextResponse.json(
    {
      data: withSettlementCurrency({
        ...rest,
        status: await buyerPurchaseStatus(prisma, purchase),
      }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
