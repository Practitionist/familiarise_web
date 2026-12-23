/**
 * The TDS tab's response bodies as Zod schemas and the periods it picks from,
 * shared by the route that builds them and the screen that parses them.
 * Client-safe: no Prisma client.
 */

import { z } from "zod";

import { istFinancialYearLabel } from "@/lib/compliance/ist-period";
import { indianFyQuarterOf } from "@/lib/compliance/tds-return";

export const TDS_QUARTERS = [1, 2, 3, 4] as const;
export type TdsQuarter = (typeof TDS_QUARTERS)[number];
const QUARTER_NUMBERS: readonly number[] = TDS_QUARTERS;

export const QUARTER_LABELS: Record<TdsQuarter, string> = {
  1: "Q1 (Apr–Jun)",
  2: "Q2 (Jul–Sep)",
  3: "Q3 (Oct–Dec)",
  4: "Q4 (Jan–Mar)",
};

/** `?quarter`: 1 to 4. */
export const tdsQuarterSchema = z.coerce
  .number()
  .int()
  .refine((n): n is TdsQuarter => QUARTER_NUMBERS.includes(n));

/** A financial year label such as `2026-27`. */
export const financialYearSchema = z.string().regex(/^\d{4}-\d{2}$/);

/** The financial year open in India now; 1 April starts at 00:00 IST. */
export function getCurrentFY(now: Date = new Date()): string {
  return istFinancialYearLabel(now);
}

/** The quarter open in India now. */
export function getCurrentQuarter(now: Date = new Date()): TdsQuarter {
  return tdsQuarterSchema.parse(indianFyQuarterOf(now).quarter);
}

const fyLabel = (startYear: number) =>
  `${startYear}-${String(startYear + 1).slice(2)}`;

/** This financial year and the two before it, newest first. */
export function recentFinancialYears(now: Date = new Date()): string[] {
  const startYear = Number.parseInt(getCurrentFY(now).slice(0, 4), 10);
  return [startYear, startYear - 1, startYear - 2].map(fyLabel);
}

const quarterSummarySchema = z.object({
  financialYear: z.string(),
  quarter: z.number().int(),
  totalConsultants: z.number().int().nonnegative(),
  /** Paise. */
  totalAmountCredited: z.number(),
  /** Paise. */
  totalTDSDeducted: z.number(),
  totalRecords: z.number().int().nonnegative(),
  unfiledRecords: z.number().int().nonnegative(),
});
export type TdsQuarterSummary = z.infer<typeof quarterSummarySchema>;

/** A financial year's four quarters. */
export const quarterlySummarySchema = z.object({
  financialYear: z.string(),
  quarters: z.array(quarterSummarySchema),
});

const TDS_DEDUCTEE_KINDS = ["EXPERT", "ORGANIZATION"] as const;
export type TdsDeducteeKind = (typeof TDS_DEDUCTEE_KINDS)[number];

/** One deductee's withholding in one quarter, from the stored records. */
const tdsQuarterRowSchema = z.object({
  /** `expert:<profile id>` or `org:<organization id>`. */
  id: z.string(),
  kind: z.enum(TDS_DEDUCTEE_KINDS),
  name: z.string().nullable(),
  /** Null where the viewer may not see it. */
  email: z.string().nullable(),
  /** The expert's user id; null for an organisation. */
  userId: z.string().nullable(),
  organizationId: z.string().nullable(),
  panLast4: z.string().nullable(),
  /** Null for an organisation, whose PAN carries no verified mark. */
  isPanVerified: z.boolean().nullable(),
  /** The sections the quarter's records were withheld under. */
  sections: z.array(z.string()),
  /** Paise credited in the quarter. */
  creditedPaise: z.number(),
  /** Paise withheld in the quarter, net of reversals. */
  tdsPaise: z.number(),
  challans: z.array(z.string()),
  certificates: z.array(z.string()),
  recordCount: z.number().int().nonnegative(),
  unfiledCount: z.number().int().nonnegative(),
});
export type TdsQuarterRow = z.infer<typeof tdsQuarterRowSchema>;

export const tdsQuarterPageSchema = z.object({
  financialYear: z.string(),
  quarter: z.number().int(),
  rows: z.array(tdsQuarterRowSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  /** How many deductees the read kept when the quarter holds more than it takes; null for a whole quarter. */
  cappedDeductees: z.number().int().nonnegative().nullable(),
});

/** A closed quarter that still holds records with no filing recorded. */
const tdsDueQuarterSchema = z.object({
  financialYear: z.string(),
  quarter: z.number().int(),
  /** Paise withheld in the unfiled records, net of reversals. */
  tdsPaise: z.number(),
  recordCount: z.number().int().positive(),
});
export type TdsDueQuarter = z.infer<typeof tdsDueQuarterSchema>;

/** Oldest quarter first. */
export const tdsDueQuartersSchema = z.object({
  quarters: z.array(tdsDueQuarterSchema),
});

/** The quarter's current return export: the one a filing is recorded for. Null when none was made. */
export const tdsReturnExportSchema = z.object({
  export: z
    .object({
      exportedAt: z.string().datetime(),
      recordCount: z.number().int().nonnegative(),
    })
    .nullable(),
});

/** What recording a filing takes, beside its reason. */
export const tdsFilingShape = {
  financialYear: z
    .string()
    .regex(/^\d{4}-\d{2}$/, "Invalid financialYear format (expected YYYY-YY)"),
  quarter: z.coerce.number().int().min(1).max(4),
  recordId: z.string().trim().min(1).optional(),
  filingDate: z.string().trim().min(1).optional(),
  challanNumber: z.string().trim().max(64).optional(),
  bsrCode: z.string().trim().max(32).optional(),
  ackNumber: z.string().trim().max(64).optional(),
  certificateNumber: z.string().trim().max(64).optional(),
  isReportedInForm26Q: z.boolean().optional(),
  /** The return export that was filed, as `view=export` names it; marking a quarter filed needs it. */
  exportedAt: z.string().datetime().optional(),
};
