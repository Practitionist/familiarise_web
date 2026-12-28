/**
 * What an expert still has to give us before money can reach them, as one
 * pure derivation (#1675 PR-Y2). The Earnings banner, the Get-paid page's step
 * list and the Home needs-you row all read THIS, so the three surfaces cannot
 * disagree about what is missing.
 *
 * The shape borrows Stripe Connect's vocabulary: `currentlyDue` is what stands
 * between the expert and their next payout, `eventuallyDue` is what we will
 * need at some point but nothing waits on today. A GSTIN is only ever
 * eventually due — most experts are below the registration threshold.
 *
 * Prisma-free on purpose: the inputs are structural so the client can import
 * the labels without dragging the database client into the bundle.
 */

import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

import { NAME_MATCH_AUTO_VERIFY_MIN } from "./holder-name-match";

export type RequirementCode =
  | "PAN"
  | "PAN_NAME"
  | "PAN_CONFIRMATION"
  | "TAX_ENTITY_TYPE"
  | "PAYOUT_ACCOUNT"
  | "ACCOUNT_VERIFICATION"
  | "ACCOUNT_NAME_REVIEW"
  | "ACCOUNT_NAME_MISMATCH"
  | "GSTIN";

/** The payout account's name check against the PAN name; null until the bank validated it. */
type AccountNameCheck =
  "AWAITING_PAN_NAME" | "MATCHED" | "NEEDS_REVIEW" | "REFUSED" | "APPROVED";

export interface Requirement {
  code: RequirementCode;
  label: string;
  href: string;
}

/** The first gate a payout fails, in the order `checkPayoutEligibility` tests them. */
export type PayoutEligibilityReason =
  | "LIVE_PAYOUTS_OFF"
  | "NON_INDIA"
  | "NO_ACCOUNT"
  | "UNVERIFIED"
  | "PAN_NOT_CONFIRMED"
  | "NAME_UNDER_REVIEW"
  | "NAME_MISMATCH"
  | PayoutAccountHoldReason
  | "BELOW_MINIMUM";

export type PayoutAccountHoldReason =
  "PAYOUT_ACCOUNT_FROZEN" | "PAYOUT_ACCOUNT_COOLING_OFF";

/** Submitted payout details wait this long before a payout may reach them. */
export const PAYOUT_ACCOUNT_COOLING_OFF_MS = 48 * 60 * 60 * 1000;

/** Shown beside every form that submits payout details, before they are sent. */
export const PAYOUT_ACCOUNT_WAIT_COPY = `Payouts to the details you submit wait ${PAYOUT_ACCOUNT_COOLING_OFF_MS / 3_600_000} hours, even if they are the details you already use. Only a first account, added before any money is owed to you, skips the wait.`;

export interface PayoutAccountHoldInput {
  payoutsAllowedFromAt?: Date | string | null;
  payoutsFrozenAt?: Date | string | null;
}

/** When the destination last changed, read off the cooling-off stamp it set; null when never stamped. */
export function payoutAccountChangedAt(
  account: PayoutAccountHoldInput,
): number | null {
  return account.payoutsAllowedFromAt
    ? new Date(account.payoutsAllowedFromAt).getTime() -
        PAYOUT_ACCOUNT_COOLING_OFF_MS
    : null;
}

/** Above this, an org payout also needs a Familiarise admin's co-approval. It is added to approved payouts not paid yet, at any age, and those paid in the window below. */
export const ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE = 5_000_000;
export const ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** So does one minted within this long after its payout account changed. */
export const ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS = 7 * 24 * 60 * 60 * 1000;

/** The rule's amount and window as people read them. */
export const ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE =
  formatCurrencyAmountDroppingZeroFraction(
    ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE,
    "INR",
  );
export const ORG_PAYOUT_PLATFORM_APPROVAL_DAYS =
  ORG_PAYOUT_PLATFORM_APPROVAL_WINDOW_MS / 86_400_000;

/** Which organisation payouts need that co-approval, in words that follow "An organisation payout". */
export const ORG_PAYOUT_PLATFORM_APPROVAL_RULE = `that takes the organisation above ${ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE}, counting approved payouts not paid yet and those paid in the last ${ORG_PAYOUT_PLATFORM_APPROVAL_DAYS} days, or was created within ${ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS / 86_400_000} days of a change to its payout account`;

/** Why a payout needs the co-approval; `recentPaise` is what the organisation's other payouts already add up to. */
export type OrgPayoutPlatformReview =
  { why: "amount"; recentPaise: number } | { why: "account-changed" };

/** Null when the organisation's own approval is enough. `recentPaise` comes from `recentOrgPayoutPaise`. */
export function orgPayoutPlatformReview(
  payout: { amountPaise: number; createdAt: Date },
  account: PayoutAccountHoldInput | null,
  recentPaise: number,
): OrgPayoutPlatformReview | null {
  if (
    payout.amountPaise + recentPaise >
    ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE
  ) {
    return { why: "amount", recentPaise };
  }
  const changedAt = account ? payoutAccountChangedAt(account) : null;
  return changedAt !== null &&
    payout.createdAt.getTime() - changedAt < ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS
    ? { why: "account-changed" }
    : null;
}

/** Why mint must skip this default account right now, or null when it may pay it. */
export function payoutAccountHold(
  account: PayoutAccountHoldInput,
  now: Date = new Date(),
): PayoutAccountHoldReason | null {
  if (account.payoutsFrozenAt) return "PAYOUT_ACCOUNT_FROZEN";
  if (
    account.payoutsAllowedFromAt &&
    new Date(account.payoutsAllowedFromAt).getTime() > now.getTime()
  ) {
    return "PAYOUT_ACCOUNT_COOLING_OFF";
  }
  return null;
}

type HeldNameCheck = "AWAITING_PAN_NAME" | "NEEDS_REVIEW" | "REFUSED";

/** What the expert reads under an account its name check holds back; a passing check needs no line. */
export const NAME_CHECK_LINE: Record<HeldNameCheck, string> = {
  AWAITING_PAN_NAME:
    "We'll check this account's name once your PAN is confirmed.",
  NEEDS_REVIEW:
    "The name on this account is close to the name on your PAN but not the same. Our team is checking it.",
  REFUSED:
    "We couldn't confirm that this account is in the name on your PAN. Add an account in your own name, or send a cancelled cheque or bank statement for this account to support so our team can review it.",
};

/** Under an account held for review because the bank's answer carried no holder name to compare. */
export const NO_BANK_NAME_LINE =
  "Your bank didn't share the name on this account, so our team will check it before payouts start.";

/** The same, when neither the ₹1 nor a document has reached us yet. */
export const NO_BANK_NAME_PROOF_OR_DOCUMENT_LINE =
  "Your bank didn't share the name on this account. Send ₹1 from this account with your UPI app, or send us a cancelled cheque or bank statement, and our team will check it.";

/** The same, on an account the ₹1 proved: only a document is missing. */
export const NO_BANK_NAME_DOCUMENT_LINE =
  "Your bank didn't share the name on this account. Send us a cancelled cheque or bank statement and our team will check it.";

/** Under a typed account whose name matches the PAN: only the ₹1 from it proves the expert holds it. */
export const PROOF_OF_CONTROL_LINE =
  "The name on this account matches your PAN. Send ₹1 from this account with your UPI app to start payouts now, or our team will check it.";

/**
 * Under a held account nobody has proven: a close name, or none from the bank, still needs the ₹1
 * from it or a document before the team can approve it.
 */
export const PROOF_OR_DOCUMENT_LINE =
  "We couldn't confirm the name on this account against your PAN. Send ₹1 from this account with your UPI app, or send us a cancelled cheque or bank statement, and our team will check it.";

/**
 * Why an account held for review waits and what the expert can still send, as the expert may read
 * it: never the bank's name or the score.
 * - `PROOF_OF_CONTROL`: the name matches, and only the ₹1 from the account is missing.
 * - `PROOF_OR_DOCUMENT`: a close name, and neither the ₹1 nor a document yet.
 * - `NO_BANK_NAME_PROOF_OR_DOCUMENT`: no name from the bank, and neither the ₹1 nor a document yet.
 * - `NO_BANK_NAME_DOCUMENT`: no name from the bank on an account the ₹1 proved; a document is missing.
 * - `NO_BANK_NAME`: no name from the bank, and the expert's document is on its case.
 */
export type NameReviewNote =
  | "PROOF_OF_CONTROL"
  | "PROOF_OR_DOCUMENT"
  | "NO_BANK_NAME_PROOF_OR_DOCUMENT"
  | "NO_BANK_NAME_DOCUMENT"
  | "NO_BANK_NAME";

/** The note for an account in review, from what only the server reads. */
export function nameReviewNote(row: {
  nameCheck: string | null;
  bankRegisteredName: string | null;
  nameMatchScore: number | null;
  fundAccountValidationId: string | null;
  documentSent: boolean;
}): NameReviewNote | null {
  if (row.nameCheck !== "NEEDS_REVIEW") return null;
  const proven = row.fundAccountValidationId !== null;
  if (!/[\p{L}\p{N}]/u.test(row.bankRegisteredName ?? "")) {
    if (row.documentSent) return "NO_BANK_NAME";
    return proven ? "NO_BANK_NAME_DOCUMENT" : "NO_BANK_NAME_PROOF_OR_DOCUMENT";
  }
  if (proven) return null;
  if ((row.nameMatchScore ?? 0) >= NAME_MATCH_AUTO_VERIFY_MIN)
    return "PROOF_OF_CONTROL";
  return row.documentSent ? null : "PROOF_OR_DOCUMENT";
}

const LINE_FOR_NOTE: Record<NameReviewNote, string> = {
  PROOF_OF_CONTROL: PROOF_OF_CONTROL_LINE,
  PROOF_OR_DOCUMENT: PROOF_OR_DOCUMENT_LINE,
  NO_BANK_NAME_PROOF_OR_DOCUMENT: NO_BANK_NAME_PROOF_OR_DOCUMENT_LINE,
  NO_BANK_NAME_DOCUMENT: NO_BANK_NAME_DOCUMENT_LINE,
  NO_BANK_NAME: NO_BANK_NAME_LINE,
};

/** True when the page offers the ₹1 from the account under it. */
export function noteOffersRupee(note: NameReviewNote | null): boolean {
  return (
    note === "PROOF_OF_CONTROL" ||
    note === "PROOF_OR_DOCUMENT" ||
    note === "NO_BANK_NAME_PROOF_OR_DOCUMENT"
  );
}

/** True when the page offers the cancelled cheque or bank statement under it. */
export function noteOffersDocument(note: NameReviewNote | null): boolean {
  return (
    note === "PROOF_OR_DOCUMENT" ||
    note === "NO_BANK_NAME_PROOF_OR_DOCUMENT" ||
    note === "NO_BANK_NAME_DOCUMENT"
  );
}

/** The line under an account its name check holds back, or null when none does. */
export function nameCheckLine(account: {
  nameCheck: string | null;
  nameReview: NameReviewNote | null;
}): string | null {
  const held = heldNameCheck(account.nameCheck);
  if (!held) return null;
  if (held === "NEEDS_REVIEW" && account.nameReview)
    return LINE_FOR_NOTE[account.nameReview];
  return NAME_CHECK_LINE[held];
}

function isHeldNameCheck(nameCheck: string): nameCheck is HeldNameCheck {
  return Object.hasOwn(NAME_CHECK_LINE, nameCheck);
}

/** The name check that holds a validated account back, or null when none does. */
export function heldNameCheck(nameCheck: string | null): HeldNameCheck | null {
  return nameCheck !== null && isHeldNameCheck(nameCheck) ? nameCheck : null;
}

export interface DefaultAccountState {
  isVerified: boolean;
  nameCheck: AccountNameCheck | null;
}

export interface PayoutRequirementsInput {
  expertProfileId: string;
  taxInfo: {
    panLast4: string | null;
    panHolderName: string | null;
    gstin: string | null;
    taxEntityType: string | null;
  } | null;
  defaultAccount: DefaultAccountState | null;
  /** ExpertEarnings rows of any status — the signal that money exists. */
  earningsCount: number;
  isIndianResident: boolean;
  livePayoutsEnabled: boolean;
}

export interface PayoutRequirements {
  currentlyDue: Requirement[];
  eventuallyDue: Requirement[];
  /** True when the payout account itself stands in the way of a transfer. */
  blocked: boolean;
}

export function payoutSettingsHref(expertProfileId: string): string {
  // The hub section itself.
  return `/dashboard/expert/${encodeURIComponent(expertProfileId)}/settings/get-paid`;
}

const REQUIREMENT_LABEL: Record<RequirementCode, string> = {
  PAYOUT_ACCOUNT: "Add a bank account or UPI ID",
  ACCOUNT_VERIFICATION: "Verify your bank account",
  ACCOUNT_NAME_REVIEW: "The name on your bank account is being checked",
  ACCOUNT_NAME_MISMATCH:
    "We couldn't confirm that your bank account is in the name on your PAN",
  PAN: "Add your PAN",
  PAN_NAME: "Add your name exactly as it is on your PAN",
  PAN_CONFIRMATION: "Your PAN is not confirmed yet",
  TAX_ENTITY_TYPE: "Tell us if you work as an individual or a business",
  GSTIN: "Add your GSTIN if you are registered",
};

/** The page anchor each step scrolls to; the codes share a card per subject. */
const REQUIREMENT_ANCHOR: Record<RequirementCode, string> = {
  PAYOUT_ACCOUNT: "account",
  ACCOUNT_VERIFICATION: "account",
  ACCOUNT_NAME_REVIEW: "account",
  ACCOUNT_NAME_MISMATCH: "account",
  PAN: "pan",
  PAN_NAME: "pan",
  PAN_CONFIRMATION: "pan",
  TAX_ENTITY_TYPE: "pan",
  GSTIN: "gstin",
};

/** What stands between an unverified default account and a payout. */
function accountRequirement(
  account: DefaultAccountState,
  panComplete: boolean,
): RequirementCode | null {
  switch (account.nameCheck) {
    case "AWAITING_PAN_NAME":
      // A missing PAN or PAN name is its own step; only a complete one waits on us.
      return panComplete ? "PAN_CONFIRMATION" : null;
    case "NEEDS_REVIEW":
      return "ACCOUNT_NAME_REVIEW";
    case "REFUSED":
      return "ACCOUNT_NAME_MISMATCH";
    default:
      return "ACCOUNT_VERIFICATION";
  }
}

function requirement(
  code: RequirementCode,
  expertProfileId: string,
): Requirement {
  return {
    code,
    label: REQUIREMENT_LABEL[code],
    href: `${payoutSettingsHref(expertProfileId)}#${REQUIREMENT_ANCHOR[code]}`,
  };
}

/** The steps still missing, the account's first: due now or later is decided by the caller. */
function missingRequirements(
  taxInfo: PayoutRequirementsInput["taxInfo"],
  defaultAccount: PayoutRequirementsInput["defaultAccount"],
  isIndianResident: boolean,
): RequirementCode[] {
  const missing: RequirementCode[] = [];
  const panComplete = Boolean(taxInfo?.panLast4 && taxInfo.panHolderName);

  if (!defaultAccount) missing.push("PAYOUT_ACCOUNT");
  else if (!defaultAccount.isVerified) {
    const blocker = accountRequirement(defaultAccount, panComplete);
    if (blocker) missing.push(blocker);
  }
  // Section 194-O reaches residents only; a non-resident's withholding is the
  // Section 195 path, which the payout job refuses to automate anyway.
  if (isIndianResident && !taxInfo?.panLast4) missing.push("PAN");
  // The name on the PAN is what every payout account is checked against.
  else if (isIndianResident && !taxInfo?.panHolderName)
    missing.push("PAN_NAME");
  // A null entity type forfeits the ₹5L 194-O exemption, so it is asked for
  // wherever PAN is.
  if (isIndianResident && !taxInfo?.taxEntityType) {
    missing.push("TAX_ENTITY_TYPE");
  }
  return missing;
}

/**
 * The account comes first because it is the only thing that stops a transfer
 * outright; a missing PAN only over-withholds (Section 194-O's no-PAN rate),
 * so it is due now only once there are earnings to withhold from.
 */
export function payoutRequirements(
  input: PayoutRequirementsInput,
): PayoutRequirements {
  const {
    expertProfileId,
    taxInfo,
    defaultAccount,
    earningsCount,
    isIndianResident,
  } = input;
  const hasEarnings = earningsCount >= 1;
  const missing = missingRequirements(
    taxInfo,
    defaultAccount,
    isIndianResident,
  );

  const currentlyDue: Requirement[] = [];
  const eventuallyDue: Requirement[] = [];
  for (const code of missing) {
    (hasEarnings ? currentlyDue : eventuallyDue).push(
      requirement(code, expertProfileId),
    );
  }
  if (isIndianResident && !taxInfo?.gstin) {
    eventuallyDue.push(requirement("GSTIN", expertProfileId));
  }

  return {
    currentlyDue,
    eventuallyDue,
    blocked: !defaultAccount?.isVerified,
  };
}

export interface PayoutEligibilityGateInput {
  livePayoutsEnabled: boolean;
  isIndianResident: boolean;
  defaultAccount: (DefaultAccountState & PayoutAccountHoldInput) | null;
  readyAmount: number;
  minimumAmount: number;
  now?: Date;
}

/** Why an unverified account cannot be paid, by its name check. */
const UNVERIFIED_REASON: Record<
  AccountNameCheck | "UNCHECKED",
  PayoutEligibilityReason
> = {
  UNCHECKED: "UNVERIFIED",
  AWAITING_PAN_NAME: "PAN_NOT_CONFIRMED",
  NEEDS_REVIEW: "NAME_UNDER_REVIEW",
  REFUSED: "NAME_MISMATCH",
  MATCHED: "UNVERIFIED",
  APPROVED: "UNVERIFIED",
};

/**
 * The first failing gate, or null when a payout can go out. The order is the
 * order the batch job would refuse in, so the expert is told the thing that
 * actually stops the money rather than the first thing we happened to check.
 */
export function payoutEligibilityReason(
  input: PayoutEligibilityGateInput,
): PayoutEligibilityReason | null {
  if (!input.livePayoutsEnabled) return "LIVE_PAYOUTS_OFF";
  if (!input.isIndianResident) return "NON_INDIA";
  if (!input.defaultAccount) return "NO_ACCOUNT";
  if (!input.defaultAccount.isVerified) {
    return UNVERIFIED_REASON[input.defaultAccount.nameCheck ?? "UNCHECKED"];
  }
  const hold = payoutAccountHold(input.defaultAccount, input.now);
  if (hold) return hold;
  if (input.readyAmount < input.minimumAmount) return "BELOW_MINIMUM";
  return null;
}
