/**
 * The approved sentences an expert reads about a failed payout and about money they owe, in one
 * place so the bell, the email and the Earnings page say the same thing. Pure; amounts are whole
 * paise, shown as "₹4,000" (or "₹4,000.50" when there are paise).
 */
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";
import { MAX_PAYOUT_ATTEMPTS } from "@/lib/payments/payouts/constants";

/** Which approved failure sentence a payout's notice carries. */
export type PayoutFailureNoticeKind =
  "BAD_ACCOUNT" | "RETRYING" | "RETRIES_EXHAUSTED" | "OTHER";

/** The first word of a stored failure reason: the payout held practice money, from before the go-live moment. */
export const BEFORE_GO_LIVE_CODE = "BEFORE_GO_LIVE";

/** Whether a payout failed for practice money, by its stored reason. */
export const failedForPracticeMoney = (reason: string | null | undefined) =>
  reason?.startsWith(BEFORE_GO_LIVE_CODE) ?? false;

/** What the expert or the organisation reads about a payout that held practice money. */
export const PRACTICE_PAYOUT_WORDS =
  "This payout held money from practice bookings, paid before our payments went live. Practice bookings aren't paid out. Anything else in it goes out with the next weekly payout.";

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

/** Whether a sent payout went to an account the payee no longer uses: replaced since, or removed. */
export const wentToEarlierAccount = (
  sentFundAccountId: string | null,
  account: { isDefault: boolean } | null,
): boolean => Boolean(sentFundAccountId) && !account?.isDefault;

/**
 * The same of an organisation's payout: its one account row is edited in place, so an earlier account is a sent fund
 * account other than the one that row names now.
 */
export const orgWentToEarlierAccount = (
  sentFundAccountId: string | null,
  account: { razorpayFundAccountId: string | null } | null,
): boolean =>
  Boolean(sentFundAccountId) &&
  sentFundAccountId !== account?.razorpayFundAccountId;

/** The earlier account a payout was sent to, as the payee and staff read it; null when it is the one in use. */
export const earlierAccountOf = (payout: {
  sentFundAccountId: string | null;
  payoutAccount: {
    isDefault: boolean;
    accountNumberLast4: string | null;
  } | null;
}): { last4: string | null } | null =>
  wentToEarlierAccount(payout.sentFundAccountId, payout.payoutAccount)
    ? { last4: payout.payoutAccount?.accountNumberLast4 ?? null }
    : null;

/** The first sentence of a payout the bank returned after it was paid. */
export const payoutReturnedFirstSentence = (amountPaise: number): string =>
  `The bank sent back your payout of ${rupees(amountPaise)}.`;

/** What follows that sentence, or a failure's, when the payout had gone to an earlier account. */
export const goesToCurrentAccount = (first: string): string =>
  `${first} The money is safe in your balance. We'll send it to your current account with the next weekly payout that account can take.`;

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

/** A bank charged a fee on a disputed payment, and the expert was at fault for a session it paid for. */
export function disputeFeeChargedMessage(
  feePaise: number,
  cutShort: boolean,
): string {
  const why = cutShort
    ? "a session it paid for was cut short on your side"
    : "you didn't join a session it paid for";
  return `A learner disputed a payment with their bank, and the bank charged a fee of ${rupees(feePaise)}. You pay it because ${why}. We take it from your next payouts, and each payout still sends you at least ₹250.`;
}

/** The same fee, for the organisation that is paid for its salaried expert's sessions. */
export function orgDisputeFeeChargedMessage(
  feePaise: number,
  expertName: string | null,
  cutShort: boolean,
): string {
  const who = expertName ?? "an expert on your team";
  const why = cutShort
    ? `a session it paid for was cut short on ${who}’s side`
    : `${who} didn’t join a session it paid for`;
  return `A learner disputed a payment with their bank, and the bank charged a fee of ${rupees(feePaise)}. Your organisation pays it because ${why}, and you’re paid for their sessions. We take it from your next payouts.`;
}

/** The fee is off whoever paid it: the bank gave it back, or the session no longer counts against the expert. */
export function disputeFeeLiftedMessage(
  feePaise: number,
  because: "GIVEN_BACK" | "NOT_AT_FAULT",
  lifted: {
    organisation: boolean;
    /** What they had paid of it, for us to send back. */
    paidPaise: number;
  },
): string {
  const { organisation, paidPaise } = lifted;
  const who = organisation
    ? "Your organisation no longer pays"
    : "You no longer pay";
  const whose = organisation ? "your expert" : "you";
  const why =
    because === "GIVEN_BACK"
      ? "The bank gave it back."
      : `The session it was for is no longer counted against ${whose}.`;
  const back =
    paidPaise > 0
      ? ` ${rupees(paidPaise)} of it was already paid, so we’ll send that by bank transfer, less anything owed to us by then.`
      : "";
  return `${who} the ${rupees(feePaise)} bank fee on a disputed payment. ${why}${back}`;
}

/** Staff sent back a returned fee the payee had already paid. */
export function disputeFeeSentMessage(
  sentPaise: number,
  organisation: boolean,
): string {
  return `We sent ${organisation ? "your organisation" : "you"} ${rupees(sentPaise)} by bank transfer: a bank fee on a disputed payment that had been taken from a payout and is no longer owed.`;
}

/** Staff ruled again that our own problem lost a session, so the pay taken back for it is the payee's again. */
export function sessionPayGivenBackMessage(given: {
  sessionWhen: string;
  organisation: boolean;
  /** What had come off what they are paid. */
  givenPaise: number;
  /** What of it they had already paid, for us to send. */
  toSendPaise: number;
}): string {
  const { sessionWhen, organisation, givenPaise, toSendPaise } = given;
  const whose = organisation ? "your expert’s" : "your";
  const theirs = organisation ? "your organisation’s" : "yours";
  const next =
    toSendPaise > 0
      ? `We’ll send ${toSendPaise === givenPaise ? "it" : `${rupees(toSendPaise)} of it`} by bank transfer, less anything owed to us by then.`
      : "It no longer comes off your next payouts.";
  return `We’ve corrected our record: a problem on our side stopped ${whose} session on ${sessionWhen}. The ${rupees(givenPaise)} we took back for it is ${theirs} again. ${next}`;
}

/** Staff ruled again that a session was lost on the expert's side, so its pay is not the payee's. */
export function sessionPayTakenMessage(taken: {
  sessionWhen: string;
  organisation: boolean;
  /** What they owe us for it now. */
  owedPaise: number;
  /** What comes off pay not sent yet, or off money we had still to send them. */
  unsentPaise: number;
}): string {
  const { sessionWhen, organisation, owedPaise, unsentPaise } = taken;
  const what = organisation
    ? `your expert’s session on ${sessionWhen} was missed or cut short on their side, so your organisation isn’t paid for it`
    : `your session on ${sessionWhen} was missed or cut short on your side, so you aren’t paid for it`;
  const unsent =
    unsentPaise > 0
      ? ` ${rupees(unsentPaise)} comes off money we hadn’t sent yet.`
      : "";
  const owed =
    owedPaise > 0
      ? ` ${organisation ? "Your organisation owes" : "You owe"} us ${rupees(owedPaise)}. We take it from your next payouts${organisation ? "" : ", and each payout still sends you at least ₹250"}.`
      : "";
  return `We’ve corrected our record: ${what}.${unsent}${owed}`;
}

/** Staff sent back pay for a session, or a returned fee and pay together, the payee had already paid. */
export function returnedMoneySentMessage(
  sentPaise: number,
  organisation: boolean,
  /** What of it a later correction made owed again, before the transfer was recorded. */
  owedAgainPaise = 0,
): string {
  const who = organisation ? "your organisation" : "you";
  const sent = `We sent ${who} ${rupees(sentPaise)} by bank transfer`;
  if (owedAgainPaise > 0) {
    return `${sent}. Our record of the session changed again after we sent it, so ${who} ${organisation ? "owes" : "owe"} us ${rupees(owedAgainPaise)} again. We take it from ${organisation ? "its" : "your"} next payouts.`;
  }
  return `${sent}: money ${who} had already paid us that is no longer owed.`;
}

/** The Earnings page's one line while the expert owes the platform money. */
export function expertOwesLine(
  owedPaise: number,
  /** A bank fee on a disputed payment is part of what they owe. */
  includesDisputeFee = false,
): string {
  if (includesDisputeFee) {
    return `You owe ${rupees(owedPaise)}, which includes a bank fee on a disputed payment. We take it from your next payouts, and each payout still sends you at least ₹250.`;
  }
  return `You owe ${rupees(owedPaise)} from a session that was refunded after you were paid. We take it from your next payouts, and each payout still sends you at least ₹250.`;
}

/** What a failed or returned payout row needs to say which approved sentence is still true of it. */
export interface FailedPayoutFacts {
  status: string;
  amountPaise: number;
  failureClass: "BAD_ACCOUNT" | "TRANSIENT" | "OTHER" | null;
  failureCode: string | null;
  attempt: number;
  /** It completed before the bank returned it. */
  completedBeforeReturn: boolean;
  /** A successor payout retries it. */
  retried: boolean;
  /** Earnings it released are still in the balance, unclaimed by any payout. */
  moneyWaiting: boolean;
  /** It had gone to an account the expert no longer uses. */
  earlierAccount: boolean;
  /** A retry, or the weekly payout, can still pay it: the account is the verified default out of any hold, and no stop switch or pause holds payouts. */
  retryPossible: boolean;
}

/** What happened to a payout to an earlier account, without the steps that would mend that account. */
function earlierAccountFirstSentence(f: FailedPayoutFacts): string {
  if (f.failureClass === "BAD_ACCOUNT") {
    return payoutFailureFirstSentence(
      "BAD_ACCOUNT",
      f.amountPaise,
      f.failureCode,
    );
  }
  if (f.completedBeforeReturn)
    return payoutReturnedFirstSentence(f.amountPaise);
  if (f.failureClass !== "TRANSIENT") {
    return payoutFailureFirstSentence("OTHER", f.amountPaise);
  }
  return payoutFailureFirstSentence(
    f.attempt >= MAX_PAYOUT_ATTEMPTS ? "RETRIES_EXHAUSTED" : "RETRYING",
    f.amountPaise,
  );
}

/**
 * The line a failed or returned payout shows: its whole approved notice while the money still waits for the
 * step that notice names, otherwise only the notice's first sentence, which stays true. Null keeps the
 * row's existing words (an OTHER failure, or no class).
 */
export function payoutFailureLine(f: FailedPayoutFacts): string | null {
  if (f.status !== "FAILED" && f.status !== "REVERSED") return null;
  if (f.earlierAccount) {
    const first = earlierAccountFirstSentence(f);
    return f.moneyWaiting ? goesToCurrentAccount(first) : first;
  }
  const line = (kind: PayoutFailureNoticeKind, whole: boolean) =>
    whole
      ? payoutFailureMessage(kind, f.amountPaise, f.failureCode)
      : payoutFailureFirstSentence(kind, f.amountPaise, f.failureCode);
  if (f.failureClass === "BAD_ACCOUNT")
    return line("BAD_ACCOUNT", f.moneyWaiting);
  if (f.failureClass !== "TRANSIENT" || f.completedBeforeReturn) return null;
  if (f.retried) return line("RETRYING", false);
  // The weekly payout is promised only while one could pay the money, as a retry is.
  if (f.attempt >= MAX_PAYOUT_ATTEMPTS) {
    return line("RETRIES_EXHAUSTED", f.moneyWaiting && f.retryPossible);
  }
  return line("RETRYING", f.moneyWaiting && f.retryPossible);
}
