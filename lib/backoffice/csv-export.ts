/**
 * CSV export for a back-office list. The list route reads its own filtered
 * rows without paging and hands them here. Client-safe: no Prisma.
 */

import { escapeCsvField } from "@/lib/csv/keyset-export";
import { toOperatorWallTime, type Instant } from "@/lib/time/operator-zone";

// 5,000 rows stay far below 4 MB, the size from which a download goes through a storage presigned URL.
export const CSV_EXPORT_ROW_CAP = 5_000;

/** Set to "1" on an export that stopped at the row cap. */
export const CSV_EXPORT_TRUNCATED_HEADER = "X-Export-Truncated";

export interface CsvColumn<Row> {
  header: string;
  cell: (row: Row) => string | number | null | undefined;
}

// Excel reads a file as UTF-8 only when it opens with a byte-order mark.
const BYTE_ORDER_MARK = "\uFEFF";

/**
 * RFC 4180 text, one line per row under a header line. A cell that starts
 * with =, +, - or @ and is not a plain number gets a leading quote, so a
 * spreadsheet shows it as text and never runs it as a formula.
 */
export function toCsv<Row>(
  rows: readonly Row[],
  columns: readonly CsvColumn<Row>[],
): string {
  const lines = [
    columns.map((column) => escapeCsvField(column.header)),
    ...rows.map((row) =>
      columns.map((column) => escapeCsvField(column.cell(row))),
    ),
  ];
  return (
    BYTE_ORDER_MARK +
    lines.map((cells) => cells.join(",")).join("\r\n") +
    "\r\n"
  );
}

/** Paise as rupees with two decimals and no grouping: 150000 is "1500.00". */
export function csvRupees(paise: number): string {
  return (paise / 100).toFixed(2);
}

/** An instant as India time, "2026-11-01 09:30"; empty for none. */
export function csvOperatorTime(instant: Instant | null | undefined): string {
  return toOperatorWallTime(instant).replace("T", " ");
}

/**
 * The download for rows read with `take: CSV_EXPORT_ROW_CAP + 1`: a row past
 * the cap is dropped and the response says the export is incomplete.
 */
export function csvExportResponse<Row>(
  name: string,
  rows: readonly Row[],
  columns: readonly CsvColumn<Row>[],
  now: Date = new Date(),
): Response {
  const truncated = rows.length > CSV_EXPORT_ROW_CAP;
  const day = toOperatorWallTime(now).slice(0, 10);
  return new Response(
    toCsv(truncated ? rows.slice(0, CSV_EXPORT_ROW_CAP) : rows, columns),
    {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}-${day}.csv"`,
        "Cache-Control": "no-store",
        ...(truncated ? { [CSV_EXPORT_TRUNCATED_HEADER]: "1" } : {}),
      },
    },
  );
}
