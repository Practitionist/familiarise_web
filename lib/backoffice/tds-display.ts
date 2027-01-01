/**
 * How a quarter's TDS row reads, on the TDS tab and in its CSV. Client-safe:
 * no Prisma client.
 */

import { csvRupees, type CsvColumn } from "./csv-export";
import type { TdsDeducteeKind, TdsQuarterRow } from "./tds-schemas";

export const DEDUCTEE_KIND_LABEL: Record<TdsDeducteeKind, string> = {
  EXPERT: "Expert",
  ORGANIZATION: "Organisation",
};

/** The stored last four characters behind a mask; null when no PAN is on file. */
export const maskedPan = (panLast4: string | null): string | null =>
  panLast4 ? `XXXXXX${panLast4}` : null;

/** A row is filed once every one of its records has a filing recorded. */
export const tdsFilingLabel = (row: Pick<TdsQuarterRow, "unfiledCount">) =>
  row.unfiledCount === 0 ? "Filed" : "Not filed";

const PAN_VERIFIED_CSV = new Map<boolean | null, string>([
  [true, "Yes"],
  [false, "No"],
  [null, ""],
]);

const joined = (values: readonly string[]) => values.join("; ");

/** The table's columns, so the file holds what the tab shows for the quarter. */
export const TDS_QUARTER_CSV_COLUMNS: CsvColumn<TdsQuarterRow>[] = [
  { header: "Deductee", cell: (row) => row.name },
  { header: "Type", cell: (row) => DEDUCTEE_KIND_LABEL[row.kind] },
  { header: "Email", cell: (row) => row.email },
  { header: "PAN", cell: (row) => maskedPan(row.panLast4) },
  {
    header: "PAN verified",
    cell: (row) => PAN_VERIFIED_CSV.get(row.isPanVerified),
  },
  { header: "Section", cell: (row) => joined(row.sections) },
  {
    header: "Credited after refunds",
    cell: (row) => csvRupees(row.creditedPaise),
  },
  { header: "TDS withheld", cell: (row) => csvRupees(row.tdsPaise) },
  { header: "Challan", cell: (row) => joined(row.challans) },
  { header: "Certificate", cell: (row) => joined(row.certificates) },
  { header: "Filing", cell: tdsFilingLabel },
];
