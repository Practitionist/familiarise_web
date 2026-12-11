import * as z from "zod";

import { CalendarDaySchema } from "@/schemas/calendar-day";
import { HttpsUrlSchema } from "@/schemas/url";

/** `POST .../billing-account/purchase-orders`; `poDate` and `validUntil` are calendar days. */
export const CreatePurchaseOrderBodySchema = z.object({
  poNumber: z.string().min(1).max(64),
  poDate: CalendarDaySchema,
  validUntil: CalendarDaySchema.nullable().optional(),
  totalAmountPaise: z.coerce.number().int().min(0),
  uploadedDocUrl: HttpsUrlSchema.nullable().optional(),
});
