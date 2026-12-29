/** A bank transfer's own reference (UTR), as the money dialogs and their doors take it. */
export const BANK_REFERENCE = /^[A-Za-z0-9]{6,35}$/;
export const BANK_REFERENCE_HINT =
  "The bank’s reference: 6 to 35 letters or digits.";
