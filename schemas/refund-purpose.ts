import { z } from "zod";

/** What a money refund on a plan is for: the choice the person sending it makes, with no default. */
export const refundPurposeSchema = z.enum(["PART_OF_OWED", "GOODWILL"]);
export type RefundPurposeChoice = z.infer<typeof refundPurposeSchema>;
