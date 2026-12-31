/** How an admin knows who is asking when the person cannot use the account's mailbox. */
import { z } from "zod";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { IdentityFact } from "@/lib/compliance/privacy-link";

const FACT_KINDS = [
  "last-booking-date",
  "booked-with",
  "booked-title",
  "last-payment-date",
  "last-payment-amount",
  "invoice-number",
] as const satisfies readonly IdentityFact[];

/** The kinds of fact the person got right, never what they said, and whether a video call was made. */
export const identityCheckShape = {
  facts: z.array(z.enum(FACT_KINDS)).max(FACT_KINDS.length).optional(),
  videoCallMade: z.boolean().optional(),
};

/** Refuses with `otherwise` unless two different facts and a video call were checked. */
export function assertFactsAndCall(
  body: { facts?: IdentityFact[]; videoCallMade?: boolean },
  otherwise: string,
): void {
  if (new Set(body.facts).size < 2 || !body.videoCallMade) {
    throw new OpsRefusal("IDENTITY_NOT_CHECKED", otherwise, 400);
  }
}
