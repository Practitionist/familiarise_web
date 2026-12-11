/**
 * What a consultant still has to give us before money can reach them, as one
 * pure derivation (#1675 PR-Y2). The Earnings banner, the Get-paid page's step
 * list and the Home needs-you row all read THIS, so the three surfaces cannot
 * disagree about what is missing.
 *
 * The shape borrows Stripe Connect's vocabulary: `currentlyDue` is what stands
 * between the consultant and their next payout, `eventuallyDue` is what we will
 * need at some point but nothing waits on today. A GSTIN is only ever
 * eventually due — most consultants are below the registration threshold.
 *
 * Prisma-free on purpose: the inputs are structural so the client can import
 * the labels without dragging the database client into the bundle.
 */

export type RequirementCode =
  | "PAN"
  | "TAX_ENTITY_TYPE"
  | "PAYOUT_ACCOUNT"
  | "ACCOUNT_VERIFICATION"
  | "GSTIN";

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
  | PayoutAccountHoldReason
  | "CLAWBACK_RECOVERY_PAUSE"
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

/** An org payout above this also needs a Familiarise admin's co-approval. */
export const ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE = 5_000_000;
/** So does one minted within this long after its payout account changed. */
export const ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS = 7 * 24 * 60 * 60 * 1000;

export function orgPayoutNeedsPlatformApproval(
  payout: { amountPaise: number; createdAt: Date },
  account: PayoutAccountHoldInput | null,
): boolean {
  if (payout.amountPaise > ORG_PAYOUT_PLATFORM_APPROVAL_ABOVE_PAISE) {
    return true;
  }
  const changedAt = account ? payoutAccountChangedAt(account) : null;
  return (
    changedAt !== null &&
    payout.createdAt.getTime() - changedAt < ORG_PAYOUT_ACCOUNT_CHANGE_REVIEW_MS
  );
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

export interface PayoutRequirementsInput {
  expertProfileId: string;
  taxInfo: {
    panLast4: string | null;
    gstin: string | null;
    taxEntityType: string | null;
  } | null;
  defaultAccount: { isVerified: boolean } | null;
  /** ConsultantEarnings rows of any status — the signal that money exists. */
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

export function payoutSettingsHref(consultantProfileId: string): string {
  // The hub section itself.
  return `/dashboard/consultant/${encodeURIComponent(consultantProfileId)}/settings/get-paid`;
}

const REQUIREMENT_LABEL: Record<RequirementCode, string> = {
  PAYOUT_ACCOUNT: "Add a bank account or UPI ID",
  ACCOUNT_VERIFICATION: "Verify your bank account",
  PAN: "Add your PAN",
  TAX_ENTITY_TYPE: "Tell us if you work as an individual or a business",
  GSTIN: "Add your GSTIN if you are registered",
};

/** The page anchor each step scrolls to; the codes share a card per subject. */
const REQUIREMENT_ANCHOR: Record<RequirementCode, string> = {
  PAYOUT_ACCOUNT: "account",
  ACCOUNT_VERIFICATION: "account",
  PAN: "pan",
  TAX_ENTITY_TYPE: "pan",
  GSTIN: "gstin",
};

function requirement(
  code: RequirementCode,
  consultantProfileId: string,
): Requirement {
  return {
    code,
    label: REQUIREMENT_LABEL[code],
    href: `${payoutSettingsHref(consultantProfileId)}#${REQUIREMENT_ANCHOR[code]}`,
  };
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
    expertProfileId: consultantProfileId,
    taxInfo,
    defaultAccount,
    earningsCount,
    isIndianResident,
  } = input;
  const hasEarnings = earningsCount >= 1;
  const missing: RequirementCode[] = [];

  if (!defaultAccount) missing.push("PAYOUT_ACCOUNT");
  else if (!defaultAccount.isVerified) missing.push("ACCOUNT_VERIFICATION");
  // Section 194-O reaches residents only; a non-resident's withholding is the
  // Section 195 path, which the payout job refuses to automate anyway.
  if (isIndianResident && !taxInfo?.panLast4) missing.push("PAN");
  // A null entity type forfeits the ₹5L 194-O exemption, so it is asked for
  // wherever PAN is.
  if (isIndianResident && !taxInfo?.taxEntityType) {
    missing.push("TAX_ENTITY_TYPE");
  }

  const currentlyDue: Requirement[] = [];
  const eventuallyDue: Requirement[] = [];
  for (const code of missing) {
    (hasEarnings ? currentlyDue : eventuallyDue).push(
      requirement(code, consultantProfileId),
    );
  }
  if (isIndianResident && !taxInfo?.gstin) {
    eventuallyDue.push(requirement("GSTIN", consultantProfileId));
  }

  return {
    currentlyDue,
    eventuallyDue,
    blocked: missing.some(
      (code) => code === "PAYOUT_ACCOUNT" || code === "ACCOUNT_VERIFICATION",
    ),
  };
}

export interface PayoutEligibilityGateInput {
  livePayoutsEnabled: boolean;
  isIndianResident: boolean;
  defaultAccount: ({ isVerified: boolean } & PayoutAccountHoldInput) | null;
  readyAmount: number;
  minimumAmount: number;
  now?: Date;
  /** Unrecovered clawback receivable; above the pause line no payout is minted. */
  outstandingClawbackPaise: number;
  clawbackPausePaise: number;
}

/**
 * The first failing gate, or null when a payout can go out. The order is the
 * order the batch job would refuse in, so the consultant is told the thing that
 * actually stops the money rather than the first thing we happened to check.
 */
export function payoutEligibilityReason(
  input: PayoutEligibilityGateInput,
): PayoutEligibilityReason | null {
  if (!input.livePayoutsEnabled) return "LIVE_PAYOUTS_OFF";
  if (!input.isIndianResident) return "NON_INDIA";
  if (!input.defaultAccount) return "NO_ACCOUNT";
  if (!input.defaultAccount.isVerified) return "UNVERIFIED";
  const hold = payoutAccountHold(input.defaultAccount, input.now);
  if (hold) return hold;
  if (input.outstandingClawbackPaise > input.clawbackPausePaise) {
    return "CLAWBACK_RECOVERY_PAUSE";
  }
  if (input.readyAmount < input.minimumAmount) return "BELOW_MINIMUM";
  return null;
}
