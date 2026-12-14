import { NextResponse } from "next/server";

import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { ledgerSummarySchema } from "@/schemas/backoffice/reconciliation";

/** ADMIN-only: the latest full ledger check and whether it completed. */
export async function GET() {
  const auth = await requireBackofficeSurface("payouts.manage");
  if (auth.error) return auth.error;
  const ledger = await prisma.ledgerReconciliationReport.findFirst({
    where: { scope: "full" },
    orderBy: { runAt: "desc" },
    select: {
      id: true,
      runAt: true,
      isBalanced: true,
      scope: true,
      summary: true,
    },
  });
  const summary = ledgerSummarySchema.safeParse(ledger?.summary);
  const ledgerReport = ledger
    ? {
        id: ledger.id,
        runAt: ledger.runAt,
        isBalanced: ledger.isBalanced,
        scope: ledger.scope,
        status: summary.success ? summary.data.status : "UNKNOWN",
      }
    : null;
  return NextResponse.json(
    { ledgerReport },
    { headers: { "Cache-Control": "no-store" } },
  );
}
