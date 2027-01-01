/**
 * GET /api/admin/experts/[expertProfileId]/debt
 *
 * What an expert owes and why, line by line from the ledger, with the transient failures still waiting
 * for their retry and the expert's latest classified payout failure. A read: no ops log row.
 */
import { NextRequest, NextResponse } from "next/server";
import { PayoutStatus } from "@prisma/client";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { readExpertDebt } from "@/lib/data/expert-debt";
import { MAX_PAYOUT_ATTEMPTS } from "@/lib/payments/payouts/constants";
import { reportSentryError } from "@/lib/observability/report";
import { refusalResponse } from "@/lib/backoffice/ops-refusal";
import { parseExpertDebtParams } from "@/lib/payments/payouts/expert-debt";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ expertProfileId: string }> },
) {
  try {
    const auth = await requireBackofficeSurface("payouts.read");
    if (auth.error) return auth.error;
    let expertProfileId: string;
    try {
      expertProfileId = parseExpertDebtParams(await params);
    } catch (refused) {
      const response = refusalResponse(refused);
      if (response) return response;
      throw refused;
    }
    const expert = await prisma.expertProfile.findUnique({
      where: { id: expertProfileId },
      select: { id: true },
    });
    if (!expert) {
      return NextResponse.json(
        { error: "Expert not found.", code: "NOT_FOUND" },
        { status: 404 },
      );
    }
    const debt = await readExpertDebt(prisma, expertProfileId);
    const openRetries = await prisma.expertPayout.findMany({
      where: {
        expertProfileId,
        failureClass: "TRANSIENT",
        status: { in: [PayoutStatus.FAILED, PayoutStatus.REVERSED] },
        processedAt: null,
        retriedBy: null,
        attempt: { lt: MAX_PAYOUT_ATTEMPTS },
      },
      orderBy: { failedAt: "asc" },
      select: { id: true, attempt: true, failedAt: true, failureCode: true },
    });
    const lastFailure = await prisma.expertPayout.findFirst({
      where: { expertProfileId, failureClass: { not: null } },
      orderBy: [{ failedAt: "desc" }, { id: "desc" }],
      select: { id: true, failureClass: true, failureCode: true },
    });
    return NextResponse.json(
      withAmountCurrency({
        owedPaise: debt.owedPaise,
        lines: debt.lines,
        openRetries: openRetries.map((p) => ({
          payoutId: p.id,
          attempt: p.attempt,
          failedAt: p.failedAt,
          failureCode: p.failureCode,
        })),
        lastFailure: lastFailure
          ? {
              payoutId: lastFailure.id,
              failureClass: lastFailure.failureClass,
              failureCode: lastFailure.failureCode,
            }
          : null,
      }),
    );
  } catch (error) {
    reportSentryError(error, { subsystem: "admin", op: "expert-debt.read" });
    return NextResponse.json(
      { error: "Something went wrong — please try again.", code: "FAILED" },
      { status: 500 },
    );
  }
}
