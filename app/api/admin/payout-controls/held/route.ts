/**
 * GET /api/admin/payout-controls/held — PENDING expert payouts a risk gate held, newest first, with
 * their gates; staff and admins read it.
 */
import { NextRequest, NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { heldPayoutsQuerySchema } from "@/schemas/payout-controls";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("payouts.read");
  if (auth.error) return auth.error;
  const parsed = heldPayoutsQuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues[0]?.message ?? "Invalid request",
        code: "INVALID_QUERY",
      },
      { status: 400 },
    );
  }
  const { cursor, limit } = parsed.data;
  const rows = await prisma.expertPayout.findMany({
    where: { status: "PENDING", holdGates: { isEmpty: false } },
    select: {
      id: true,
      expertProfileId: true,
      amountPaise: true,
      isInstant: true,
      holdGates: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    take: limit + 1,
  });
  const page = rows.slice(0, limit);
  return NextResponse.json(
    withAmountCurrency({
      payouts: page,
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    }),
    { headers: { "Cache-Control": "no-store" } },
  );
}
