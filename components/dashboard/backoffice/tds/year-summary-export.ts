/**
 * The year summary file: one line per deductee for a financial year, read a
 * page at a time from the year view of the TDS route.
 */

import { z } from "zod";

import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { guardCsvFormula } from "@/lib/csv/keyset-export";

const consultantBreakdownSchema = z.object({
  deducteeKey: z.string(),
  expertProfileId: z.string().nullable(),
  organizationId: z.string().nullable(),
  userId: z.string().nullable(),
  consultantName: z.string().nullable(),
  consultantEmail: z.string().nullable(),
  panLast4: z.string().nullable(),
  isPanVerified: z.boolean(),
  /** Paise. */
  totalCredited: z.number(),
  /** Paise. */
  totalTDS: z.number(),
  recordCount: z.number().int().nonnegative(),
  allFiled: z.boolean(),
});
export type ConsultantBreakdown = z.infer<typeof consultantBreakdownSchema>;

/** One page of the year view; `deducteeCount` counts every deductee in the year. */
export const consultantsPageSchema = z.object({
  financialYear: z.string(),
  consultants: z.array(consultantBreakdownSchema),
  total: z.number().int().nonnegative(),
  deducteeCount: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
});

const EXPORT_PAGE_SIZE = 100;

/**
 * Every row behind a paged read: it steps by the page size the server
 * answered and stops at the total or at an empty page.
 */
export async function collectConsultantPages<T>(
  read: (
    page: number,
  ) => Promise<{ consultants: T[]; total: number; pageSize: number }>,
): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; ; page++) {
    const batch = await read(page);
    all.push(...batch.consultants);
    if (batch.consultants.length === 0) return all;
    if (page * batch.pageSize >= batch.total) return all;
  }
}

async function fetchConsultantsPage(fy: string, page: number, q: string) {
  const params = new URLSearchParams({
    fy,
    view: "consultants",
    page: String(page),
    pageSize: String(EXPORT_PAGE_SIZE),
    filing: "ALL",
  });
  if (q.trim()) params.set("q", q.trim());
  return readListBody(
    await fetch(`/api/admin/tds?${params}`),
    consultantsPageSchema,
    "Failed to fetch the year summary",
  );
}

/** Every cell of this file is quoted, after the shared formula guard. */
function quotedCsvCell(value: string): string {
  return `"${guardCsvFormula(value).replaceAll('"', '""')}"`;
}

/** The file's text: a fixed header row, then one line per deductee. */
export function yearSummaryCsv(
  fy: string,
  consultants: readonly ConsultantBreakdown[],
): string {
  const rows = [
    [
      "Financial Year",
      "Consultant Name",
      "Email",
      "User ID",
      "Masked PAN",
      "Total Credited (INR)",
      "TDS Deducted (INR)",
      "Deduction Count",
      "Form 26Q (Form 140) Status",
    ],
    ...consultants.map((c) => [
      fy,
      c.consultantName ?? "Unnamed Expert",
      c.consultantEmail ?? "",
      c.userId ?? c.expertProfileId ?? "",
      c.panLast4 ? `XXXXXX${c.panLast4}` : "Missing",
      (c.totalCredited / 100).toFixed(2),
      (c.totalTDS / 100).toFixed(2),
      String(c.recordCount),
      c.allFiled ? "Filed" : "Pending",
    ]),
  ];
  return rows
    .map((r) => r.map((cell) => quotedCsvCell(String(cell))).join(","))
    .join("\n");
}

/** Reads every deductee of the year that `q` matches and saves the file; throws when a page fails. */
export async function downloadYearSummary(fy: string, q: string) {
  const consultants = await collectConsultantPages((page) =>
    fetchConsultantsPage(fy, page, q),
  );
  const blob = new Blob([yearSummaryCsv(fy, consultants)], {
    type: "text/csv;charset=utf-8;",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `tds-breakdown-${fy}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}
