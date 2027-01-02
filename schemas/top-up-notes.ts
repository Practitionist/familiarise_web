import { z } from "zod";

/** The notes a wallet top-up's gateway order carries: the mint writes them and the capture reads them through this. */
export const topUpNotesSchema = z.object({
  type: z.literal("credit_purchase"),
  /** The top-up's idempotency key. */
  walletEntryOrderId: z.string().min(1),
  organizationId: z.string().min(1),
  billingAccountId: z.string().min(1),
  /** Whole paise, as text: gateway notes hold strings only. */
  amountPaise: z.string().regex(/^[1-9]\d*$/),
});

/** What the credit needs of them. */
export const topUpCreditSchema = topUpNotesSchema.pick({
  walletEntryOrderId: true,
  amountPaise: true,
});

export type TopUpNotes = z.infer<typeof topUpNotesSchema>;
