import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  csvExportResponse,
  csvOperatorTime,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { exportOpsLog, readOpsLog } from "@/lib/backoffice/ops-log-read";
import type { OpsLogRow } from "@/lib/backoffice/ops-log-types";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { OpsLogFiltersSchema } from "@/schemas/ops-log";

const QuerySchema = OpsLogFiltersSchema.extend({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  // "csv" answers with the whole filtered log as a file, without paging.
  format: z.enum(["csv"]).optional(),
});

/** Every column reads the list row, so a file holds nothing the page does not send. */
const OPS_LOG_CSV_COLUMNS: CsvColumn<OpsLogRow>[] = [
  { header: "When (IST)", cell: (r) => csvOperatorTime(r.createdAt) },
  { header: "Who", cell: (r) => r.actorName },
  { header: "Role", cell: (r) => userRoleLabel(r.actorRole) },
  { header: "Action", cell: (r) => r.action },
  { header: "Record kind", cell: (r) => r.targetKind },
  { header: "Record ID", cell: (r) => r.targetId },
  { header: "Person", cell: (r) => r.target?.person?.name },
  { header: "Booking", cell: (r) => r.target?.booking?.title },
  { header: "Reason", cell: (r) => r.reason },
  { header: "Operator ID", cell: (r) => r.actorUserId },
];

/** The audit log's API twin: one page of it, or the filtered log as CSV, scoped to the viewer. */
export async function GET(req: NextRequest) {
  const auth = await requireBackofficeSurface("opsLog.read");
  if (auth.error) return auth.error;
  const parsed = QuerySchema.safeParse(
    Object.fromEntries(req.nextUrl.searchParams),
  );
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query", code: "INVALID_QUERY" },
      { status: 400 },
    );
  }
  const { page, format, ...filters } = parsed.data;
  const viewer = {
    userId: auth.session.user.id,
    role: String(auth.session.user.role ?? ""),
  };
  if (format === "csv") {
    return csvExportResponse(
      "audit-log",
      await exportOpsLog({ viewer, filters }),
      OPS_LOG_CSV_COLUMNS,
    );
  }
  const result = await readOpsLog({ viewer, filters, page });
  return NextResponse.json(result, {
    headers: { "Cache-Control": "no-store" },
  });
}
