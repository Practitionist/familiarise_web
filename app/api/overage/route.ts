import { requireApiAuth } from "@/lib/auth-helpers";
import prisma from "@/lib/prisma";
import { NextResponse } from "next/server";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

/**
 * #775 — list the caller's outstanding CHARGE_MEMBER overage charges.
 *
 * GET /api/overage
 *
 * Backs the member-facing "pay your overage" surface. Only PENDING/FAILED
 * member-owed side-charges are listed — CHARGED/REVERSED ones have settled and
 * drop out. Ownership is scoped through the side-`Payment.userId`.
 */
export async function GET() {
  const authResult = await requireApiAuth();
  if (authResult.error) return authResult.error;
  const userId = authResult.session.user.id;

  const rows = await prisma.overageEvent.findMany({
    relationLoadStrategy: "join",
    where: {
      overageBehavior: "CHARGE_MEMBER",
      chargeStatus: { in: ["PENDING", "FAILED"] },
      payment: { is: { userId } },
    },
    select: {
      id: true,
      marginalPaise: true,
      chargeStatus: true,
      createdAt: true,
      programAssignment: {
        select: {
          program: {
            select: {
              name: true,
              contract: {
                select: { organization: { select: { name: true } } },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json({
    charges: rows.map((r) => ({
      id: r.id,
      amountPaise: r.marginalPaise,
      currency: SETTLEMENT_CURRENCY,
      status: r.chargeStatus,
      programName: r.programAssignment.program.name,
      orgName: r.programAssignment.program.contract.organization.name,
      createdAt: r.createdAt,
    })),
  });
}
