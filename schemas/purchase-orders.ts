import { z } from "zod";

import { CalendarDaySchema } from "@/schemas/calendar-day";
import { HttpsUrlSchema } from "@/schemas/url";

/**
 * The `Currency` enum stays on the column, but the API writes only INR: nothing
 * downstream compares a PO's currency with what is drawn from it.
 */
const CurrencySchema = z.literal("INR");

/** `POST .../billing-account/purchase-orders`; `poDate` and `validUntil` are calendar days. */
export const CreatePurchaseOrderBodySchema = z.object({
  poNumber: z.string().min(1).max(64),
  poDate: CalendarDaySchema,
  validUntil: CalendarDaySchema.nullable().optional(),
  totalAmountPaise: z.coerce.number().int().min(0),
  currency: CurrencySchema.default("INR"),
  uploadedDocUrl: HttpsUrlSchema.nullable().optional(),
});
