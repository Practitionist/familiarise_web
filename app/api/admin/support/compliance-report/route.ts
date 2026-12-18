import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { supportError } from "@/lib/api/support-http";
import { supportMonthlyComplianceReport } from "@/lib/support/case-service";
import { operatorYearMonth } from "@/lib/time/operator-zone";

const QuerySchema = z.object({
  year: z.coerce.number().int().min(2020).max(2100),
  month: z.coerce.number().int().min(1).max(12),
});

export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("compliance.manage");
    if (auth.error) return auth.error;

    const defaults = operatorYearMonth(new Date());
    const parsed = QuerySchema.safeParse({
      year: req.nextUrl.searchParams.get("year") ?? defaults.year,
      month: req.nextUrl.searchParams.get("month") ?? defaults.month,
    });
    if (!parsed.success) {
      return supportError({
        status: 400,
        code: "VALIDATION_FAILED",
        detail: parsed.error.flatten(),
        context: { route: "admin.support.compliance-report", action: "get" },
      });
    }

    const [report, legacyGrievances] = await Promise.all([
      supportMonthlyComplianceReport(parsed.data.year, parsed.data.month),
      // Complaints from the old form are rows nothing answers; staff must see any that exist.
      prisma.dpdpGrievance.count(),
    ]);

    return NextResponse.json({ data: { ...report, legacyGrievances } });
  } catch (cause) {
    return supportError({
      status: 500,
      code: "INTERNAL",
      cause,
      context: { route: "admin.support.compliance-report", action: "get" },
    });
  }
}
