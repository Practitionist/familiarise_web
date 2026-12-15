/**
 * The approved sentences an expert reads about a failed payout and about money they owe, in one
 * place so the bell, the email and the Earnings page say the same thing. Pure; amounts are whole
 * paise, shown as "₹4,000" (or "₹4,000.50" when there are paise).
 */
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

/** Which approved failure sentence a payout's notice carries. */
export type PayoutFailureNoticeKind =
  | "BAD_ACCOUNT"
  | "RETRYING"
  | "RETRIES_EXHAUSTED"
  | "OTHER";

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** RazorpayX's bad-account reason codes, in the words quoted after "the bank said:". */
const BANK_SAID: Readonly<Record<string, string>> = {
  bank_account_closed: "account closed",
  bank_account_frozen: "account frozen",
  bank_account_invalid: "account details invalid",
  beneficiary_account_dormant: "account dormant",
  invalid_ifsc_code: "IFSC code invalid",
  beneficiary_account_invalid: "account details invalid",
  beneficiary_vpa_invalid: "UPI ID invalid",
  invalid_beneficiary: "account details invalid",
};

/** The bank's reason in plain words; a code outside the bad-account list reads as invalid details. */
export function bankSaidWords(code: string | null | undefined): string {
  return (code && BANK_SAID[code]) ?? "account details invalid";
}

/** The first sentence of each failure notice: true of that payout for as long as the row is shown. */
export function payoutFailureFirstSentence(
  kind: PayoutFailureNoticeKind,
  amountPaise: number,
  code?: string | null,
): string {
  const amount = rupees(amountPaise);
  switch (kind) {
    case "BAD_ACCOUNT":
      return `Your bank couldn't accept your payout of ${amount} because the account details aren't valid (the bank said: ${bankSaidWords(code)}).`;
    case "RETRYING":
      return `Your payout of ${amount} didn't go through because of a temporary problem with the bank transfer.`;
    case "RETRIES_EXHAUSTED":
      return `We tried three times to send your payout of ${amount} and the transfer didn't go through.`;
    case "OTHER":
      return `Your payout of ${amount} didn't go through.`;
  }
}

/** The whole approved notice for a failed payout, true while its money waits for the step it names. */
export function payoutFailureMessage(
  kind: PayoutFailureNoticeKind,
  amountPaise: number,
  code?: string | null,
): string {
  const first = payoutFailureFirstSentence(kind, amountPaise, code);
  switch (kind) {
    case "BAD_ACCOUNT":
      return `${first} The money is safe in your balance. Please check your bank account on the Get paid page and verify it again. We'll pay you in the next payout after that.`;
    case "RETRYING":
      return `${first} We'll try again automatically in the next few hours. You don't need to do anything.`;
    case "RETRIES_EXHAUSTED":
      return `${first} The money is safe in your balance and will go out with the next weekly payout.`;
    case "OTHER":
      return `${first} The money is back in your balance and will go out with the next weekly payout. If this happens again, please contact support.`;
  }
}

/** An administrator recorded the expert's bank transfer to the platform. */
export function debtRepaidMessage(
  repaidPaise: number,
  owedAfterPaise: number,
): string {
  return `We've recorded your payment of ${rupees(repaidPaise)}. You now owe ${owedNow(owedAfterPaise)}.`;
}

/** An administrator cancelled part or all of what the expert owed. */
export function debtWrittenOffMessage(
  writtenOffPaise: number,
  owedAfterPaise: number,
): string {
  return `We've cancelled ${rupees(writtenOffPaise)} you owed us. You now owe ${owedNow(owedAfterPaise)}.`;
}

const owedNow = (paise: number) => (paise > 0 ? rupees(paise) : "nothing");

/** The Earnings page's one line while the expert owes the platform money. */
export function expertOwesLine(owedPaise: number): string {
  return `You owe ${rupees(owedPaise)} from a session that was refunded after you were paid. We take it from your next payouts, and each payout still sends you at least ₹250.`;
}
