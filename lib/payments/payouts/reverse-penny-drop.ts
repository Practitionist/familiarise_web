/**
 * Reverse penny drop for a consultant's payout account (#1675 PR-Y2).
 *
 * The consultant pays ₹1 from their own UPI app to the intent RazorpayX
 * mints; RazorpayX refunds it and answers with the bank account behind that
 * UPI id. We then create the contact + fund account for that account and
 * persist a reference-only row: the fund-account id, the last four digits,
 * the IFSC and the holder's name (owner decision 2026-09-20, #1771). The full
 * account number crosses this function once, in memory, and is never stored.
 *
 * Completion is asynchronous. RazorpayX also emits
 * `fund_account.validation.completed`, but that hook reaches production only,
 * so the client polls `settleReversePennyDrop` by id instead — the same
 * answer either way, without a preview-only blind spot.
 */

import prisma from "@/lib/prisma";
import { acquireLock, releaseLock } from "@/lib/redis";
import { Refusal } from "@/lib/errors/refusal";
import { PaymentError } from "@/lib/payments/core/types";
import { PaymentGateway, PayoutAccountType, Prisma } from "@prisma/client";
import { PAYOUT_ACCOUNT_SAFE_SELECT } from "@/lib/data/consultant-payout-setup";
import {
  consultantDefaultSwitchStamp,
  consultantPayoutFreezeUrl,
  emailPayoutAccountChanged,
  lockExpertPayoutDefault,
} from "./payout-account-change";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
  summariseFundAccountValidation,
  type FundAccountValidationEntity,
  type FundAccountValidationSummary,
} from "./razorpay-payouts";
import { isId, NO_ROW_ID } from "@/schemas/common/id";

export interface ReversePennyDropStart {
  validationId: string;
  upiIntent: NonNullable<FundAccountValidationSummary["upiIntent"]>;
}

export type ReversePennyDropOutcome =
  | { status: "pending" }
  | { status: "failed"; reason: string }
  | {
      status: "verified";
      account: {
        id: string;
        accountHolderName: string | null;
        bankName: string | null;
        accountNumberLast4: string | null;
        ifscCode: string | null;
        isVerified: boolean;
        isDefault: boolean;
      };
    };

function requireRazorpayX() {
  if (!isRazorpayPayoutsConfigured()) {
    throw new Refusal({
      code: "RAZORPAYX_UNCONFIGURED",
      httpStatus: 503,
      userMessage:
        "Bank verification is not switched on for the platform yet; nothing was saved.",
    });
  }
  return getRazorpayPayoutsService();
}

/**
 * The feature is enabled per RazorpayX account on request and is absent in
 * test mode, so a gateway refusal here is a modelled outcome with a manual
 * path beside it, not a fault worth a 500.
 */
async function gatewayCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof PaymentError) {
      throw new Refusal({
        code: "RPD_UNAVAILABLE",
        httpStatus: 503,
        userMessage:
          "The ₹1 verification is not available right now; add your account manually below.",
        devMessage: `reverse penny drop refused by RazorpayX: ${error.code} — ${error.message}`,
      });
    }
    throw error;
  }
}

export async function startReversePennyDrop(
  consultantProfileId: string,
): Promise<ReversePennyDropStart> {
  const razorpayX = requireRazorpayX();
  const validation = await gatewayCall(() =>
    razorpayX.createReversePennyDrop({
      // The id is the ownership proof the poll step checks against.
      referenceId: consultantProfileId,
      notes: { purpose: "consultant_payout_account_rpd" },
    }),
  );
  if (!validation.upiIntent) {
    throw new Refusal({
      code: "RPD_NO_INTENT",
      httpStatus: 502,
      userMessage:
        "The bank could not start the ₹1 verification. Try again in a moment or add your account manually.",
    });
  }
  return { validationId: validation.id, upiIntent: validation.upiIntent };
}

/** Long enough for two RazorpayX calls and two writes; short enough to self-heal. */
const SETTLE_LOCK_TTL_MS = 30_000;

/**
 * One poll: pending until the ₹1 lands; on completion the account is created
 * at RazorpayX and persisted with the validation id. A re-poll finds the row by
 * that id and returns it instead of creating a second one. The Redis lock only
 * serialises overlapping polls; the unique validation id is the durable claim.
 */
export async function settleReversePennyDrop(
  consultantProfileId: string,
  validationId: string,
): Promise<ReversePennyDropOutcome> {
  const razorpayX = requireRazorpayX();
  const validation = await gatewayCall(() =>
    razorpayX.fetchFundAccountValidation(validationId),
  );

  if (validation.referenceId !== consultantProfileId) {
    throw new Refusal({
      code: "RPD_NOT_YOURS",
      httpStatus: 404,
      userMessage: "That verification does not belong to this account.",
    });
  }
  if (validation.status === "created") return { status: "pending" };
  if (validation.accountStatus !== "valid" || !validation.bankAccount) {
    return {
      status: "failed",
      reason:
        validation.failureReason ??
        "The bank did not confirm the account behind that UPI id.",
    };
  }

  const lockKey = `rpd:settle:${validationId}`;
  const lockToken = await acquireLock(lockKey, SETTLE_LOCK_TTL_MS);
  // Another poll holds the claim; the next tick will find the persisted row.
  if (!lockToken) return { status: "pending" };
  try {
    return await persistVerifiedAccount(razorpayX, consultantProfileId, {
      ...validation,
      bankAccount: validation.bankAccount,
    });
  } finally {
    await releaseLock(lockKey, lockToken);
  }
}

async function persistVerifiedAccount(
  razorpayX: ReturnType<typeof getRazorpayPayoutsService>,
  consultantProfileId: string,
  validation: FundAccountValidationSummary & {
    bankAccount: NonNullable<FundAccountValidationSummary["bankAccount"]>;
  },
): Promise<ReversePennyDropOutcome> {
  const { accountNumber, ifsc, bankName } = validation.bankAccount;
  const accountNumberLast4 = accountNumber.slice(-4);

  const settled = await accountForValidation(
    consultantProfileId,
    validation.id,
  );
  if (settled) return settled;

  // The same bank account proved by an earlier validation.
  const existing = await prisma.payoutAccount.findFirst({
    where: {
      expertProfileId: consultantProfileId,
      provider: PaymentGateway.RAZORPAY,
      accountNumberLast4,
      ifscCode: ifsc,
      isVerified: true,
    },
    select: PAYOUT_ACCOUNT_SAFE_SELECT,
  });
  if (existing) return { status: "verified", account: existing };

  const profile = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: consultantProfileId },
    select: {
      userId: true,
      user: { select: { name: true, email: true } },
      payoutAccounts: {
        select: { razorpayContactId: true },
        where: { razorpayContactId: { not: null } },
        take: 1,
      },
    },
  });
  const holderName =
    validation.registeredName ?? profile.user.name ?? "Consultant";

  const contactId =
    profile.payoutAccounts[0]?.razorpayContactId ??
    (
      await razorpayX.createContact({
        name: holderName,
        email: profile.user.email ?? "",
        type: "vendor",
        referenceId: consultantProfileId,
      })
    ).id;
  const fundAccount = await razorpayX.createFundAccount({
    contactId,
    accountType: "bank_account",
    bankAccount: { name: holderName, ifsc, accountNumber },
  });

  // A verified account takes the default slot unless a verified default
  // already holds it — otherwise a pending manual entry would keep payouts
  // blocked after the consultant had just proved a working account.
  const currentDefault = await prisma.payoutAccount.findFirst({
    where: { expertProfileId: consultantProfileId, isDefault: true },
    select: { isVerified: true },
  });
  const becomesDefault = !currentDefault?.isVerified;
  const data = {
    expertProfileId: consultantProfileId,
    provider: PaymentGateway.RAZORPAY,
    accountType: PayoutAccountType.BANK_ACCOUNT,
    accountHolderName: holderName,
    bankName: bankName ?? undefined,
    accountNumberLast4,
    ifscCode: ifsc,
    razorpayContactId: contactId,
    razorpayFundAccId: fundAccount.id,
    fundAccountValidationId: validation.id,
    isVerified: true,
    isDefault: becomesDefault,
  };
  try {
    return await createVerifiedAccount(
      consultantProfileId,
      data,
      profile.userId,
    );
  } catch (error) {
    // A poll whose lock expired lost the race on the validation id: answer with the winner's row.
    if (isUniqueViolation(error, "fundAccountValidationId")) {
      const winner = await accountForValidation(
        consultantProfileId,
        validation.id,
      );
      if (winner) return winner;
    }
    throw error;
  }
}

async function accountForValidation(
  consultantProfileId: string,
  validationId: string,
): Promise<ReversePennyDropOutcome | null> {
  const account = await prisma.payoutAccount.findUnique({
    where: {
      fundAccountValidationId: validationId,
      expertProfileId: consultantProfileId,
    },
    select: PAYOUT_ACCOUNT_SAFE_SELECT,
  });
  return account ? { status: "verified", account } : null;
}

function isUniqueViolation(error: unknown, field: string): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code !== "P2002") return false;
  return JSON.stringify(error.meta ?? {}).includes(field);
}

async function createVerifiedAccount(
  consultantProfileId: string,
  data: Prisma.PayoutAccountUncheckedCreateInput,
  payeeUserId: string,
): Promise<ReversePennyDropOutcome> {
  if (!data.isDefault) {
    const account = await prisma.payoutAccount.create({
      data,
      select: PAYOUT_ACCOUNT_SAFE_SELECT,
    });
    return { status: "verified", account };
  }
  // Two writes on the tx client only (PG_POOL_MAX=1): one default at a time.
  const { account, stamp } = await prisma.$transaction(async (tx) => {
    await lockExpertPayoutDefault(tx, consultantProfileId);
    const next = await consultantDefaultSwitchStamp(
      tx,
      consultantProfileId,
      null,
    );
    await tx.payoutAccount.updateMany({
      where: { expertProfileId: consultantProfileId, isDefault: true },
      data: { isDefault: false },
    });
    const created = await tx.payoutAccount.create({
      data: { ...data, ...next },
      select: PAYOUT_ACCOUNT_SAFE_SELECT,
    });
    return { account: created, stamp: next };
  });
  if (stamp.payoutsAllowedFromAt) {
    await emailPayoutAccountChanged([payeeUserId], consultantPayoutFreezeUrl());
  }
  return { status: "verified", account };
}

interface ValidationWebhookEntity {
  id: string;
  reference_id?: string | null;
  fund_account?: {
    id: string;
    account_type?: string;
    vpa?: { address?: string };
  };
  status?: string;
  results?: FundAccountValidationEntity["results"];
  validation_results?: FundAccountValidationEntity["validation_results"];
  notes?: Record<string, string>;
}

function resolveValidationSummary(
  eventType:
    "fund_account.validation.completed" | "fund_account.validation.failed",
  entity: ValidationWebhookEntity,
): FundAccountValidationSummary {
  let effectiveStatus: "completed" | "failed" = "failed";
  if (entity.status === "completed" || entity.status === "failed") {
    effectiveStatus = entity.status;
  } else if (eventType === "fund_account.validation.completed") {
    effectiveStatus = "completed";
  }

  return summariseFundAccountValidation({
    id: entity.id,
    entity: "fund_account.validation",
    status: effectiveStatus,
    reference_id: entity.reference_id ?? null,
    results: entity.results,
    validation_results: entity.validation_results,
  });
}

async function applyVerifiedFundAccountUpdate(params: {
  fundAccountId: string;
  referenceId: string | null;
  vpaAddress?: string;
}): Promise<void> {
  const { fundAccountId, referenceId, vpaAddress } = params;
  const consultantWhere: Prisma.PayoutAccountWhereInput = {
    isVerified: false,
    razorpayFundAccId: fundAccountId,
    ...(referenceId ? { expertProfileId: referenceId } : {}),
  };

  // Verification keeps the holder name the payee typed; the bank's registered name is never written over it.
  await prisma.payoutAccount.updateMany({
    where: consultantWhere,
    data: {
      isVerified: true,
      ...(vpaAddress ? { upiId: vpaAddress } : {}),
    },
  });

  const orgWhere: Prisma.OrganizationPayoutAccountWhereInput = {
    status: { in: ["PENDING_VERIFICATION", "FAILED_VERIFICATION"] },
    razorpayFundAccountId: fundAccountId,
    ...(referenceId ? { id: referenceId } : {}),
  };

  await prisma.organizationPayoutAccount.updateMany({
    where: orgWhere,
    data: {
      status: "VERIFIED",
      verifiedAt: new Date(),
      ...(vpaAddress ? { upiId: vpaAddress } : {}),
    },
  });
}

async function applyFailedFundAccountUpdate(
  fundAccountId: string | undefined,
  referenceId: string | null,
): Promise<void> {
  let orgFailWhere: Prisma.OrganizationPayoutAccountWhereInput | null = null;
  if (fundAccountId) {
    orgFailWhere = {
      status: "PENDING_VERIFICATION",
      razorpayFundAccountId: fundAccountId,
      ...(referenceId ? { id: referenceId } : {}),
    };
  } else if (referenceId) {
    orgFailWhere = {
      id: referenceId,
      status: "PENDING_VERIFICATION",
    };
  }

  if (orgFailWhere) {
    await prisma.organizationPayoutAccount.updateMany({
      where: orgFailWhere,
      data: {
        status: "FAILED_VERIFICATION",
      },
    });
  }
}

export async function handleFundAccountValidationWebhook(
  eventType:
    "fund_account.validation.completed" | "fund_account.validation.failed",
  entity: ValidationWebhookEntity,
): Promise<"deferred" | void> {
  const fundAccountId = entity.fund_account?.id;
  const vpaAddress = entity.fund_account?.vpa?.address;
  const reference =
    entity.reference_id ||
    entity.notes?.expertProfileId ||
    entity.notes?.organizationPayoutAccountId ||
    null;
  // A reference another system chose names no account of ours, so it must match none.
  const referenceId =
    reference === null || isId(reference) ? reference : NO_ROW_ID;

  const summary = resolveValidationSummary(eventType, entity);
  const isCompletedAndActive =
    eventType === "fund_account.validation.completed" &&
    summary.accountStatus === "valid";

  if (isCompletedAndActive) {
    if (fundAccountId) {
      await applyVerifiedFundAccountUpdate({
        fundAccountId,
        referenceId,
        vpaAddress,
      });
    } else if (
      referenceId &&
      summary.bankAccount &&
      isRazorpayPayoutsConfigured()
    ) {
      const lockKey = `rpd:settle:${entity.id}`;
      const lockToken = await acquireLock(lockKey, SETTLE_LOCK_TTL_MS);
      if (!lockToken) {
        return "deferred";
      }
      try {
        await persistVerifiedAccount(getRazorpayPayoutsService(), referenceId, {
          ...summary,
          bankAccount: summary.bankAccount,
        });
      } finally {
        await releaseLock(lockKey, lockToken);
      }
    }
    return;
  }

  await applyFailedFundAccountUpdate(fundAccountId, referenceId);
}
