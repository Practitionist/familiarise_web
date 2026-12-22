import { z } from "zod";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import type { TypedConfirmWord } from "@/lib/ui/typed-confirm";

/** The body field that carries the word a dialog asked the operator to type. */
export const typedConfirmShape = { confirm: z.string().max(40).optional() };

/**
 * A door that refunds or cancels for more than one person always asks for a word (REFUND or CANCEL);
 * a single-target door asks only at the typed-confirm amount. Always-asked: exactly that word, else 400 `INVALID_BODY`.
 */
export const requiredConfirmShape = (word: TypedConfirmWord) => ({
  confirm: z.literal(word, { error: `Type ${word} to confirm.` }),
});

/** Refuses with 400 `CONFIRM_WORD_REQUIRED` when the word is required and the body does not carry it. */
export function assertTypedConfirm(
  confirm: string | undefined,
  word: TypedConfirmWord,
  required: boolean,
): void {
  if (required && confirm !== word) {
    throw new OpsRefusal(
      "CONFIRM_WORD_REQUIRED",
      `Type ${word} to confirm.`,
      400,
    );
  }
}
