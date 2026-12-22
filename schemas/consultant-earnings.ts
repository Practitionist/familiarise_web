import { z } from "zod";

import { financialYearSchema } from "@/lib/backoffice/tds-schemas";
import { idSchema } from "@/schemas/common/id";

/** The buckets the history route lists; Paid out is the payouts list, not earnings. */
export const EARNINGS_HISTORY_BUCKETS = [
  "AVAILABLE",
  "PENDING",
  "REFUNDED",
] as const;
export type EarningsHistoryBucket = (typeof EARNINGS_HISTORY_BUCKETS)[number];

/** `GET /api/consultant/earnings/history`: one bucket's rows older than the (createdAt, id) cursor. */
export const earningsHistoryQuerySchema = z.object({
  bucket: z.enum(EARNINGS_HISTORY_BUCKETS),
  createdAt: z.iso.datetime().transform((at) => new Date(at)),
  id: idSchema,
  limit: z.coerce.number().int().min(1).max(100).default(100),
});

/** `GET /api/consultant/earnings/export`: one Indian financial year, or every year when absent. */
export const earningsExportQuerySchema = z.object({
  fy: financialYearSchema
    .refine(
      (fy) => (Number(fy.slice(0, 4)) + 1) % 100 === Number(fy.slice(5)),
      {
        message: "The second year must follow the first",
      },
    )
    .optional(),
});
