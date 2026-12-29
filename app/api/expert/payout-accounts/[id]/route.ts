/**
 * Expert Payout Account Management API
 * Update/Delete specific payout accounts
 */

import * as Sentry from "@sentry/nextjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import {
  isLiveValidationReservation,
  isValidationReservation,
  newValidationReservation,
} from "@/lib/payments/payouts/validation-reservation";
import type { Prisma } from "@prisma/client";

import { getSession } from "@/lib/auth-server";
import { parseJsonRequest } from "@/lib/api/parse";
import { payoutAccountPatchSchema } from "@/schemas/payouts";
import {
  getRazorpayPayoutsService,
  isRazorpayPayoutsConfigured,
} from "@/lib/payments/payouts/razorpay-payouts";
import { requireFreshSession } from "@/lib/auth/step-up";
import {
  applyRateLimit,
  PAYOUT_ACCOUNT_CHECKS_PER_DAY,
  payoutAccountCheckLimiter,
} from "@/lib/rate-limit";
import {
  expertDefaultSwitchStamp,
  applyAwaitedAnswerIfReady,
  awaitAccountValidation,
  expertPayoutFreezeUrl,
  prepareAccountChangedNotice,
  sendAccountChangedNotice,
  stageAccountChangedNotice,
  lockExpertPayoutDefault,
  recordAccountValidation,
} from "@/lib/payments/payouts/payout-account-change";
import {
  expertAccountView,
  PAYOUT_ACCOUNT_READ,
} from "@/lib/data/expert-payout-setup";
interface RouteParams {
  params: Promise<{ id: string }>;
}

type PayoutAccountRecord = NonNullable<
  Awaited<ReturnType<typeof prisma.payoutAccount.findUnique>>
>;

/**
 * Asks the bank about an account again. An automatic name check is replaced by the answer, or by
 * a wait on this validation alone; one an administrator decided is never re-scored here. A bank
 * error leaves the earlier wait as it was.
 */
async function handleReverify(account: PayoutAccountRecord) {
  if (account.provider !== "RAZORPAY" || !account.razorpayFundAccId) {
    return NextResponse.json(
      {
        error:
          "Re-verification requires a Razorpay account with a fund account",
        code: "NOT_RAZORPAY_ACCOUNT",
      },
      { status: 400 },
    );
  }
  if (!isRazorpayPayoutsConfigured()) {
    return NextResponse.json(
      {
        error: "RazorpayX payouts are not configured on the platform yet",
        code: "RAZORPAYX_UNCONFIGURED",
      },
      { status: 503 },
    );
  }
  if (account.nameDecidedById) {
    return NextResponse.json(
      {
        error:
          "Our team has already decided the name check on this account, so it can't be checked again. Contact support if your bank has changed the name on it.",
        code: "NAME_CHECK_DECIDED",
      },
      { status: 409 },
    );
  }
  // Another reverify is asking the bank; its answer stands, so this one waits its turn.
  const observed = account.pendingValidationId;
  if (isLiveValidationReservation(observed)) return accountChanged();
  // The wait the account holds is swapped, never cleared: a reservation takes its place by
  // compare-and-set on the state read, so an earlier answer writes nothing while the bank is asked.
  const reservation = newValidationReservation();
  // Only a validation the bank issued is ever waited on again; an abandoned reservation is not.
  const earlier = isValidationReservation(observed) ? null : observed;
  const reserved = await prisma.payoutAccount.updateMany({
    where: {
      id: account.id,
      nameCheck: account.nameCheck,
      nameDecidedById: null,
      pendingValidationId: observed,
    },
    data: {
      pendingValidationId: reservation,
      // The wait goes on under the reservation, from when it began.
      pendingValidationAt: account.pendingValidationAt ?? new Date(),
    },
  });
  if (reserved.count === 0) return accountChanged();
  const held: Prisma.PayoutAccountWhereInput = {
    id: account.id,
    nameDecidedById: null,
    pendingValidationId: reservation,
  };
  const readValidation = (id: string) =>
    getRazorpayPayoutsService().fetchFundAccountValidation(id);
  // With no replacement the earlier wait comes back, and an answer it missed is read once.
  const restoreEarlierWait = async () => {
    await prisma.payoutAccount.updateMany({
      where: held,
      data: {
        pendingValidationId: earlier,
        ...(earlier ? {} : { pendingValidationAt: null }),
      },
    });
    if (earlier) {
      await applyAwaitedAnswerIfReady(
        readValidation,
        account.expertProfileId,
        account.id,
        earlier,
      );
    }
  };
  // Counted only by the press that holds the reservation, so presses that lose it cost no check.
  const limited = await applyRateLimit(payoutAccountCheckLimiter, account.id);
  if (limited) {
    await restoreEarlierWait();
    return checkedTooOften(limited);
  }

  let validation: Awaited<
    ReturnType<
      ReturnType<typeof getRazorpayPayoutsService>["validateBankAccount"]
    >
  >;
  try {
    validation = await getRazorpayPayoutsService().validateBankAccount(
      account.razorpayFundAccId,
      { accountType: account.accountType === "UPI" ? "vpa" : "bank_account" },
    );
  } catch (err) {
    await restoreEarlierWait();
    console.error("[payout-account] reverify failed:", err);
    return NextResponse.json(
      {
        error: "Bank verification is temporarily unavailable; try again later.",
      },
      { status: 502 },
    );
  }
  // A definite answer is scored at once; an async one leaves the account waiting on this validation only.
  const written =
    validation.accountStatus === "unknown"
      ? await awaitAccountValidation(
          account.expertProfileId,
          held,
          validation.id,
        )
      : await recordAccountValidation(account.expertProfileId, held, {
          valid: validation.accountStatus === "valid",
          registeredName: validation.registeredName,
        });
  if (written === 0) return accountChanged();
  if (validation.accountStatus === "unknown") {
    await applyAwaitedAnswerIfReady(
      readValidation,
      account.expertProfileId,
      account.id,
      validation.id,
    );
  }
  return NextResponse.json({
    success: true,
    accountStatus: validation.accountStatus,
    verification: validation.status,
    account: await safeAccount(account.id),
  });
}

/** The daily limit on "Check again", in the expert's words: how many, and when the next one opens. */
function checkedTooOften(limited: NextResponse) {
  const seconds = Number(limited.headers.get("Retry-After"));
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const hours = Math.ceil(minutes / 60);
  const wait =
    minutes < 60
      ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}`
      : `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return NextResponse.json(
    {
      error: `You can check an account ${PAYOUT_ACCOUNT_CHECKS_PER_DAY} times a day, and this one has been checked ${PAYOUT_ACCOUNT_CHECKS_PER_DAY} times. Try again in ${wait}.`,
      code: "PAYOUT_ACCOUNT_CHECK_LIMIT",
      retryAfterSeconds: seconds,
    },
    { status: 429, headers: { "Retry-After": String(seconds) } },
  );
}

function accountChanged() {
  return NextResponse.json(
    {
      error:
        "This account changed while we were checking it. Reload the page and try again.",
      code: "PAYOUT_ACCOUNT_CHANGED",
    },
    { status: 409 },
  );
}

/** What the expert may see of their own account. */
async function safeAccount(id: string) {
  const row = await prisma.payoutAccount.findUnique({
    where: { id },
    select: PAYOUT_ACCOUNT_READ,
  });
  return row ? expertAccountView(row) : null;
}

/** The caller's expert profile and the payout account of it named by `id`: 404 for either one that is not theirs. */
async function ownPayoutAccount(userId: string, id: string) {
  const expertProfile = await prisma.expertProfile.findUnique({
    where: { userId },
  });

  if (!expertProfile) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Expert profile not found" },
        { status: 404 },
      ),
    };
  }

  const account = await prisma.payoutAccount.findUnique({
    where: { id },
  });

  if (!account || account.expertProfileId !== expertProfile.id) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { error: "Payout account not found" },
        { status: 404 },
      ),
    };
  }
  return { ok: true as const, expertProfile, account };
}

/**
 * PATCH /api/expert/payout-accounts/[id]
 * Set as default account
 */
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const stale = requireFreshSession(session);
    if (stale) return stale;

    const { id } = await params;
    const { data: body, error } = await parseJsonRequest(
      payoutAccountPatchSchema,
      req,
    );
    if (error) return error;

    const owned = await ownPayoutAccount(session.user.id, id);
    if (!owned.ok) return owned.response;
    const { expertProfile, account } = owned;

    if (body.action === "reverify") {
      return handleReverify(account);
    }

    // Handle setting as default (use transaction for atomicity)
    if (body.isDefault === true && !account.isDefault) {
      const notice = await prepareAccountChangedNotice(
        [session.user.id],
        expertPayoutFreezeUrl(),
      );
      const emails = await prisma.$transaction(async (tx) => {
        await lockExpertPayoutDefault(tx, expertProfile.id);
        // A concurrent switch to this same account already committed: nothing to change.
        const current = await tx.payoutAccount.findUnique({
          where: { id },
          select: { isDefault: true },
        });
        if (current?.isDefault) return [];
        const next = await expertDefaultSwitchStamp(tx, expertProfile.id, id);
        // Unset other defaults
        await tx.payoutAccount.updateMany({
          where: {
            expertProfileId: expertProfile.id,
            isDefault: true,
          },
          data: { isDefault: false },
        });

        // Set this as default
        await tx.payoutAccount.update({
          where: { id },
          data: { isDefault: true, ...next },
        });
        return next.payoutsAllowedFromAt
          ? stageAccountChangedNotice(tx, notice)
          : [];
      });
      await sendAccountChangedNotice(emails);
    }

    return NextResponse.json({
      success: true,
      account: await safeAccount(id),
    });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "expert" } },
    );
    console.error("Error updating payout account:", error);
    return NextResponse.json(
      { error: "Failed to update payout account" },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/expert/payout-accounts/[id]
 * Remove a payout account
 */
export async function DELETE(req: NextRequest, { params }: RouteParams) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const stale = requireFreshSession(session);
    if (stale) return stale;

    const { id } = await params;

    const owned = await ownPayoutAccount(session.user.id, id);
    if (!owned.ok) return owned.response;
    const { expertProfile, account } = owned;

    // Don't allow deletion if there are pending payouts using this account
    const pendingPayouts = await prisma.expertPayout.count({
      where: {
        expertProfileId: expertProfile.id,
        status: { in: ["PENDING", "APPROVED", "PROCESSING"] },
      },
    });

    if (pendingPayouts > 0) {
      return NextResponse.json(
        { error: "Cannot delete account with pending payouts" },
        { status: 400 },
      );
    }

    // Deleting a frozen account would lift the freeze, which only an admin may do.
    if (account.payoutsFrozenAt) {
      return NextResponse.json(
        {
          error: "Payouts are frozen on this account; contact support.",
          code: "PAYOUT_ACCOUNT_FROZEN",
        },
        { status: 409 },
      );
    }

    // Delete the account and reassign default if needed (use transaction for atomicity)
    const notice = await prepareAccountChangedNotice(
      [session.user.id],
      expertPayoutFreezeUrl(),
    );
    const emails = await prisma.$transaction(async (tx) => {
      await lockExpertPayoutDefault(tx, expertProfile.id);
      // Re-read under the lock: a concurrent switch may have moved the default.
      const deleting = await tx.payoutAccount.findUnique({
        where: { id },
        select: { isDefault: true },
      });
      const anotherAccount = deleting?.isDefault
        ? await tx.payoutAccount.findFirst({
            where: {
              expertProfileId: expertProfile.id,
              id: { not: id },
            },
            orderBy: { createdAt: "desc" },
          })
        : null;
      const next = anotherAccount
        ? await expertDefaultSwitchStamp(
            tx,
            expertProfile.id,
            anotherAccount.id,
          )
        : {};

      // Delete the account
      await tx.payoutAccount.delete({
        where: { id },
      });

      // If this was default, set another as default
      if (anotherAccount) {
        await tx.payoutAccount.update({
          where: { id: anotherAccount.id },
          data: { isDefault: true, ...next },
        });
      }
      return next.payoutsAllowedFromAt
        ? stageAccountChangedNotice(tx, notice)
        : [];
    });
    await sendAccountChangedNotice(emails);

    return NextResponse.json({ success: true });
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "expert" } },
    );
    console.error("Error deleting payout account:", error);
    return NextResponse.json(
      { error: "Failed to delete payout account" },
      { status: 500 },
    );
  }
}
