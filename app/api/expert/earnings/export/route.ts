import { NextResponse, type NextRequest } from "next/server";
import { getSession } from "@/lib/auth-server";
import { keysetCsvStream } from "@/lib/csv/keyset-export";
import {
  EARNINGS_CSV_COLUMN_COUNT,
  EARNINGS_CSV_HEADER,
  earningsCsvCells,
  type EarningsCsvRow,
} from "@/lib/dashboard/earnings-csv";
import { readExpertTdsRecords } from "@/lib/data/expert-earnings-analytics";
import { readPersonalEarningsPage } from "@/lib/data/expert-earnings-history";
import { reportSentryError } from "@/lib/observability/report";
import { getFYDateRange } from "@/lib/payments/tax/tds-service";
import { applyRateLimit, earningsExportLimiter } from "@/lib/rate-limit";
import { earningsExportQuerySchema } from "@/schemas/expert-earnings";

/**
 * GET /api/expert/earnings/export?fy=2026-27 — the signed-in expert's own
 * personal earnings, then their TDS records, as CSV: one financial year, or all.
 */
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
    const limited = await applyRateLimit(
      earningsExportLimiter,
      session.user.id,
    );
    if (limited) return limited;

    const query = earningsExportQuerySchema.safeParse(
      Object.fromEntries(req.nextUrl.searchParams),
    );
    if (!query.success) {
      return NextResponse.json(
        { error: "Invalid query parameters" },
        { status: 400 },
      );
    }
    const { fy } = query.data;
    const range = fy ? getFYDateRange(fy) : null;
    const createdAt = range ? { gte: range.start, lt: range.end } : undefined;

    const stream = keysetCsvStream<EarningsCsvRow>({
      columnCount: EARNINGS_CSV_COLUMN_COUNT,
      header: EARNINGS_CSV_HEADER,
      signal: req.signal,
      errorOnFailure: true,
      fetchPage: async (cursor, take) => {
        const page = await readPersonalEarningsPage(
          expertProfileId,
          { createdAt },
          cursor,
          take,
        );
        const rows: EarningsCsvRow[] = page.rows.map((earning) => ({
          type: "EARNING",
          earning,
        }));
        // The stream ends with the page that has no cursor, so the TDS records ride on it.
        if (page.nextCursor === null) {
          const records = await readExpertTdsRecords(expertProfileId, fy);
          for (const record of records) rows.push({ type: "TDS", record });
        }
        return { rows, nextCursor: page.nextCursor };
      },
      rowToCells: earningsCsvCells,
    });

    // Read whole before answering: a host can end a broken stream as a complete 200,
    // which the browser saves as a file with rows missing.
    const file = await new Response(stream).arrayBuffer();
    return new NextResponse(file, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="familiarise-earnings-tds-${fy ?? "all-years"}.csv"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "expert",
      op: "earnings-export",
    });
    return NextResponse.json(
      { error: "Failed to export earnings" },
      { status: 500 },
    );
  }
}
