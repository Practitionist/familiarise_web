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
import { isRefusal, Refusal } from "@/lib/errors/refusal";
import { PaymentError } from "@/lib/payments/core/types";
import { PaymentGateway, PayoutAccountType, Prisma } from "@prisma/client";
import {
  expertAccountView,
  PAYOUT_ACCOUNT_READ,
  type ExpertPayoutAccount,
} from "@/lib/data/consultant-payout-setup";
import {
  EXPERT_ERASED,
  expertErasedRefusal,
  recordAccountValidation,
  saveExpertPayoutAccount,
} from "./payout-account-change";
import { recordVendorStep } from "@/lib/compliance/erasure/vendor-step";
import { recordSystemErrorSafe } from "@/lib/enterprise/system-events";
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
  | { status: "verified"; account: ExpertPayoutAccount };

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

  const profile = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: consultantProfileId },
    select: {
      userId: true,
      user: { select: { name: true, email: true, erasedAt: true } },
      payoutAccounts: {
        select: { razorpayContactId: true },
        where: { razorpayContactId: { not: null } },
        take: 1,
      },
    },
  });
  // No vendor object is made for an erased expert.
  if (profile.user.erasedAt) throw expertErasedRefusal();
  const holderName =
    validation.registeredName ?? profile.user.name ?? "Consultant";

  const existingContactId = profile.payoutAccounts[0]?.razorpayContactId;
  const contactId =
    existingContactId ??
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

  const id = await saveExpertPayoutAccount({
    expertProfileId: consultantProfileId,
    payeeUserId: profile.userId,
    details: {
      provider: PaymentGateway.RAZORPAY,
      accountType: PayoutAccountType.BANK_ACCOUNT,
      accountHolderName: holderName,
      bankName: bankName ?? undefined,
      accountNumberLast4,
      ifscCode: ifsc,
      razorpayContactId: contactId,
      razorpayFundAccId: fundAccount.id,
      fundAccountValidationId: validation.id,
    },
    // The account that paid the ₹1 is checked against the PAN name like any other; the profile name never stands in.
    validation: { valid: true, registeredName: validation.registeredName },
    // Otherwise a pending manual entry would keep payouts blocked after the expert proved a working account.
    replacesUnverifiedDefault: true,
  }).catch(async (error: unknown) => {
    // An erasure that won while the objects were made leaves them with no row to find, so they go now.
    if (isRefusal(error) && error.code === EXPERT_ERASED) {
      await retireVendorObjects(razorpayX, profile.userId, {
        razorpayContactId: existingContactId ? null : contactId,
        razorpayFundAccId: fundAccount.id,
      });
    }
    throw error;
  });
  const account = await prisma.payoutAccount.findUniqueOrThrow({
    where: { id },
    select: PAYOUT_ACCOUNT_READ,
  });
  return { status: "verified", account: expertAccountView(account) };
}

/**
 * Deactivates RazorpayX objects made for an expert erased meanwhile. The step is first queued on the
 * expert's erasure request, which the erasure retry sweep drains, so a failure here is retried.
 */
export async function retireVendorObjects(
  razorpayX: ReturnType<typeof getRazorpayPayoutsService>,
  userId: string,
  objects: { razorpayContactId: string | null; razorpayFundAccId: string },
): Promise<void> {
  const now = new Date();
  const request = await prisma.erasureRequest.findFirst({
    where: { userId },
    orderBy: { requestedAt: "desc" },
    select: { id: true },
  });
  const key = request
    ? {
        erasureRequestId: request.id,
        vendor: "RAZORPAY" as const,
        vendorRef: objects.razorpayFundAccId,
      }
    : null;
  if (key) {
    await prisma.vendorErasureOutbox.createMany({
      data: [
        { ...key, payload: { customerId: null, payoutAccounts: [objects] } },
      ],
      skipDuplicates: true,
    });
  }
  const failures: string[] = [];
  const steps: [string, string | null, (id: string) => Promise<unknown>][] = [
    [
      "fund account",
      objects.razorpayFundAccId,
      (id) => razorpayX.deactivateFundAccount(id),
    ],
    [
      "contact",
      objects.razorpayContactId,
      (id) => razorpayX.deactivateContact(id),
    ],
  ];
  for (const [label, id, deactivate] of steps) {
    if (!id) continue;
    try {
      await deactivate(id);
    } catch (error) {
      failures.push(
        `razorpayx_${label.replace(" ", "_")}:${id}: ${String(error)}`,
      );
    }
  }
  if (key) {
    await recordVendorStep(
      prisma,
      key,
      failures.length > 0
        ? { kind: "failed", error: failures.join("; ") }
        : { kind: "sent" },
      now,
    );
  } else if (failures.length > 0) {
    await recordSystemErrorSafe({
      category: "COMPLIANCE",
      summary:
        "RazorpayX objects made for an erased expert could not be deactivated",
      err: new Error(failures.join("; ")),
      context: { userId, ...objects },
    });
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
    select: PAYOUT_ACCOUNT_READ,
  });
  return account
    ? { status: "verified", account: expertAccountView(account) }
    : null;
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

/**
 * Writes the bank's answer to the expert account waiting on this very validation, of an expert not
 * erased; the typed holder name stays as typed. An answer redelivered after the wait ended writes nothing.
 */
async function answerAwaitingExpertAccount(
  validationId: string,
  fundAccountId: string,
  referenceId: string | null,
  answer: { valid: boolean; registeredName: string | null },
  extra: { upiId?: string } = {},
): Promise<void> {
  const unanswered: Prisma.PayoutAccountWhereInput = {
    pendingValidationId: validationId,
    nameCheck: null,
    razorpayFundAccId: fundAccountId,
    expertProfile: { user: { erasedAt: null } },
  };
  const account = await prisma.payoutAccount.findFirst({
    where: {
      ...unanswered,
      ...(referenceId ? { expertProfileId: referenceId } : {}),
    },
    select: { expertProfileId: true },
  });
  if (account) {
    await recordAccountValidation(
      account.expertProfileId,
      unanswered,
      answer,
      extra,
    );
  }
}

async function applyVerifiedFundAccountUpdate(params: {
  validationId: string;
  fundAccountId: string;
  referenceId: string | null;
  vpaAddress?: string;
  registeredName: string | null;
}): Promise<void> {
  const {
    validationId,
    fundAccountId,
    referenceId,
    vpaAddress,
    registeredName,
  } = params;
  await answerAwaitingExpertAccount(
    validationId,
    fundAccountId,
    referenceId,
    { valid: true, registeredName },
    vpaAddress ? { upiId: vpaAddress } : {},
  );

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

/** A completed reverse penny drop the webhook reports first: saved under the same lock a poll takes. */
async function settleFromWebhook(
  validationId: string,
  referenceId: string,
  validation: FundAccountValidationSummary & {
    bankAccount: NonNullable<FundAccountValidationSummary["bankAccount"]>;
  },
): Promise<"deferred" | void> {
  const lockKey = `rpd:settle:${validationId}`;
  const lockToken = await acquireLock(lockKey, SETTLE_LOCK_TTL_MS);
  if (!lockToken) return "deferred";
  try {
    await persistVerifiedAccount(
      getRazorpayPayoutsService(),
      referenceId,
      validation,
    );
  } catch (error) {
    // An expert erased meanwhile has nothing saved, and the event is answered.
    if (!(isRefusal(error) && error.code === EXPERT_ERASED)) throw error;
  } finally {
    await releaseLock(lockKey, lockToken);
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
        validationId: entity.id,
        fundAccountId,
        referenceId,
        vpaAddress,
        registeredName: summary.registeredName,
      });
    } else if (
      referenceId &&
      summary.bankAccount &&
      isRazorpayPayoutsConfigured()
    ) {
      return settleFromWebhook(entity.id, referenceId, {
        ...summary,
        bankAccount: summary.bankAccount,
      });
    }
    return;
  }

  if (fundAccountId && summary.accountStatus === "invalid") {
    await answerAwaitingExpertAccount(entity.id, fundAccountId, referenceId, {
      valid: false,
      registeredName: null,
    });
  }
  await applyFailedFundAccountUpdate(fundAccountId, referenceId);
}
