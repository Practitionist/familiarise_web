import * as z from "zod";

import { rupeesToPaise } from "@/lib/backoffice/rupees";

/** The body the door that records a dispute's deducted figure takes, besides its reason. */
export const recordDeductionShape = {
  deductedAmountPaise: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  /** Where the figure was read, as the operator saw it on the gateway. */
  evidence: z.string().trim().min(10).max(1_000),
};

/** What the console sends from what the operator typed, or why it cannot be sent. */
export function recordDeductionBody(input: {
  rupees: string;
  evidence: string;
  reason: string;
}):
  | { deductedAmountPaise: number; evidence: string; reason: string }
  | { error: string } {
  const paise = rupeesToPaise(input.rupees);
  if (paise === null) {
    return { error: "Enter the amount in rupees, like 3000 or 3000.50." };
  }
  const evidence = input.evidence.trim();
  if (evidence.length < 10) {
    return {
      error: "Say where you read the amount, in at least 10 characters.",
    };
  }
  return { deductedAmountPaise: paise, evidence, reason: input.reason };
}
