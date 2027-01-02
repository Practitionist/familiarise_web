import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import {
  csvExportResponse,
  csvOperatorTime,
  type CsvColumn,
} from "@/lib/backoffice/csv-export";
import { refuseListExport } from "@/lib/backoffice/list-export-gate";
import { opsActorOf, recordCsvExport } from "@/lib/backoffice/ops-action-log";
import { exportOpsLog, readOpsLog } from "@/lib/backoffice/ops-log-read";
import type { OpsLogRow } from "@/lib/backoffice/ops-log-types";
import { userRoleLabel } from "@/lib/labels/personal-dashboard";
import { reportSentryError } from "@/lib/observability/report";
import { searchId } from "@/schemas/common/id";
import { OpsLogFiltersSchema } from "@/schemas/ops-log";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

const QuerySchema = OpsLogFiltersSchema.extend({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  // "csv" answers with the whole filtered log as a file, without paging.
  format: z.enum(["csv"]).optional(),
});

const idOrNull = (value: string | undefined): string | null =>
  value ? searchId(value) : null;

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
    const refused = refuseListExport(auth.session);
    if (refused) return refused;
    try {
      const rows = await exportOpsLog({ viewer, filters });
      await recordCsvExport({
        actor: opsActorOf(auth.session),
        surface: "opsLog.read",
        list: "auditLog",
        filters: {
          surface: filters.surface ?? null,
          targetKind: filters.targetKind ?? null,
          action: filters.action ?? null,
          preset: filters.preset ?? null,
          since: filters.since ?? null,
          until: filters.until ?? null,
          // Typed text: kept only when it is an id, since a record id can be an email.
          actorUserId: idOrNull(filters.actorUserId),
          targetId: idOrNull(filters.targetId),
          targetIdApplied: Boolean(filters.targetId),
        },
        rowsRead: rows.length,
      });
      return csvExportResponse("audit-log", rows, OPS_LOG_CSV_COLUMNS);
    } catch (error) {
      reportSentryError(error, {
        subsystem: "admin",
        op: "ops-log.export",
        expected: false,
      });
      return NextResponse.json(
        { error: "The export could not be made.", code: "FAILED" },
        { status: 500 },
      );
    }
  }
  const result = await readOpsLog({ viewer, filters, page });
  return NextResponse.json(withAmountCurrency(result), {
    headers: { "Cache-Control": "no-store" },
  });
}
