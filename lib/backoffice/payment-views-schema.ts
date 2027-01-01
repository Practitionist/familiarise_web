/** The body of `GET /api/admin/payment-views`, shared by its reader and its screen. Client-safe. */
import { z } from "zod";

const person = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

const paymentViewRow = z.object({
  id: z.string(),
  viewedAt: z.string(),
  screen: z.string(),
  staff: person,
  customer: person,
  supportCase: z
    .object({ key: z.string(), reference: z.string().nullable() })
    .nullable(),
});
export type PaymentViewRow = z.infer<typeof paymentViewRow>;

export const paymentViewPageSchema = z.object({
  total: z.number().int().nonnegative(),
  views: z.array(paymentViewRow),
});
export type PaymentViewPage = z.infer<typeof paymentViewPageSchema>;
