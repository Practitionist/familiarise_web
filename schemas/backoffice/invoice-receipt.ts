import * as z from "zod";

import { istDateKey } from "@/lib/compliance/ist-period";

/**
 * The day a bank transfer was received, as the operator typed it (stored as its
 * UTC calendar day); refused only when that day is after today in IST.
 */
export const receivedOnSchema = z.coerce
  .date()
  .refine(
    (d) => d.toISOString().slice(0, 10) <= istDateKey(),
    "A receipt cannot be dated in the future.",
  );
