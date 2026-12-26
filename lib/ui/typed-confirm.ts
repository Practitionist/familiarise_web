/**
 * A money action at or above ₹10,000 asks the operator to type a word, on top of the
 * reason every money action asks for; the door refuses the request without it.
 */
export const TYPED_CONFIRM_THRESHOLD_PAISE = 1_000_000;

/** The words the dialogs show and the doors require. */
export const TYPED_CONFIRM_WORDS = {
  approve: "APPROVE",
  refund: "REFUND",
  pay: "PAY",
  cancel: "CANCEL",
  offline: "OFFLINE",
  erase: "ERASE",
} as const;
export type TypedConfirmWord =
  (typeof TYPED_CONFIRM_WORDS)[keyof typeof TYPED_CONFIRM_WORDS];

export function needsTypedConfirm(amountPaise: number | bigint): boolean {
  return typeof amountPaise === "bigint"
    ? amountPaise >= BigInt(TYPED_CONFIRM_THRESHOLD_PAISE)
    : amountPaise >= TYPED_CONFIRM_THRESHOLD_PAISE;
}

/** The same rule for an amount in any currency: one the rupee threshold cannot judge always asks. */
export function needsTypedConfirmIn(
  amountMinor: number | bigint,
  currency: string,
): boolean {
  return currency !== "INR" || needsTypedConfirm(amountMinor);
}

/** The word to type for a money amount, or none below the threshold. */
export const typedWordFor = (
  word: TypedConfirmWord,
  amountPaise: number | bigint,
): TypedConfirmWord | undefined =>
  needsTypedConfirm(amountPaise) ? word : undefined;
