import { Prisma, type PaymentAttributionSource } from "@prisma/client";

import type { Tx } from "@/lib/prisma";
import { isLockTimeout } from "@/lib/db/pg-errors";
import { practicePaymentWhere } from "@/lib/payments/go-live";
import { reportSentryError } from "@/lib/observability/report";
import { readReferralProgramConfig, recordBudgetSpend } from "./program-config";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The records of captures whose referral step failed; the key is the payment (`capture-retry.ts`). */
export const REFERRAL_RETRY_SCOPE = "referral-capture:retry";
/** How long a failing step is tried again before the token cleanup drops its record. */
const RETRY_KEPT_DAYS = 30;

/** Sessions that were never delivered and so cannot qualify a referral. */
export const UNDELIVERED_OCCURRENCE_STATUSES = [
  "CANCELLED",
  "RESCHEDULED",
  "VOIDED",
] as const;

/**
 * The first live session the payment bought, the one that must be delivered to
 * vest: a class seat's stored session numbers leave out those held before a late join.
 */
export async function firstLiveOccurrenceId(
  tx: Tx,
  payment: { id: string; appointmentId: string | null },
): Promise<string | null> {
  const { appointmentId } = payment;
  if (!appointmentId) return null;
  const seat = await tx.appointmentParticipant.findFirst({
    where: { appointmentId, paymentId: payment.id },
    select: { sessionsSold: true },
  });
  const occ = await tx.appointmentOccurrence.findFirst({
    where: {
      appointmentId,
      deletedAt: null,
      completionStatus: { notIn: [...UNDELIVERED_OCCURRENCE_STATUSES] },
      ...(seat?.sessionsSold.length
        ? { ordinal: { in: seat.sessionsSold } }
        : {}),
    },
    orderBy: { startsAt: "asc" },
    select: { id: true },
  });
  return occ?.id ?? null;
}

/** Records which source owns this buyer for this expert; the first paid sale wins, and a practice one makes way. */
export async function recordExpertCustomerRelationship(
  tx: Tx,
  row: {
    expertProfileId: string;
    buyerUserId: string;
    source: PaymentAttributionSource;
    firstPaymentId: string;
  },
): Promise<void> {
  const practice = practicePaymentWhere();
  if (practice) {
    await tx.expertCustomerRelationship.deleteMany({
      where: {
        expertProfileId: row.expertProfileId,
        buyerUserId: row.buyerUserId,
        firstPayment: practice,
      },
    });
  }
  await tx.expertCustomerRelationship.createMany({
    data: [row],
    skipDuplicates: true,
  });
}

/**
 * Runs in the capture transaction once the booking is confirmed. A cash-funded sale records
 * who owns the buyer relationship (first writer wins); a referee's first paid marketplace
 * purchase moves to QUALIFYING with the referrer's credit PENDING and its welcome discount
 * metered against the budget; a referred expert's first paid sale moves to QUALIFYING.
 * Nothing here is spendable; the vest sweep decides.
 */
export async function recordReferralCapture(
  tx: Tx,
  input: { paymentId: string; expertProfileId: string; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const payment = await tx.payment.findUnique({
    where: { id: input.paymentId },
    select: {
      id: true,
      userId: true,
      paymentStatus: true,
      appointmentId: true,
      attributionSource: true,
      attributionReferralId: true,
      welcomeDiscountPaise: true,
      legs: { where: { source: "CARD" }, select: { amountPaise: true } },
    },
  });
  if (payment?.paymentStatus !== "SUCCEEDED") return;
  const expert = await tx.expertProfile.findUnique({
    where: { id: input.expertProfileId },
    select: { userId: true },
  });
  if (!expert || expert.userId === payment.userId) return;

  // Only a gateway (cash) leg owns a relationship: never a ₹0, credit-only or org-funded sale.
  const cashPaise = payment.legs.reduce((sum, l) => sum + l.amountPaise, 0);
  if (cashPaise > 0) {
    await recordExpertCustomerRelationship(tx, {
      expertProfileId: input.expertProfileId,
      buyerUserId: payment.userId,
      source: payment.attributionSource ?? "MARKETPLACE",
      firstPaymentId: payment.id,
    });
  }

  const cfg = await readReferralProgramConfig(tx);
  if (!cfg) return;
  const windowStart = new Date(now.getTime() - cfg.qualifyWindowDays * DAY_MS);
  const qualifying = {
    status: "QUALIFYING" as const,
    qualifiedAt: now,
    qualifyingPaymentId: payment.id,
    qualifyingOccurrenceId: await firstLiveOccurrenceId(tx, payment),
  };

  if (
    payment.attributionSource === "CONSUMER_REFERRAL" &&
    payment.attributionReferralId &&
    // A ₹0 sale never earns a reward, even when the minimum order is zero.
    cashPaise > 0 &&
    cashPaise >= cfg.minOrderPaise
  ) {
    const referral = await tx.referral.findUnique({
      where: { id: payment.attributionReferralId },
      select: { id: true, referralCode: { select: { userId: true } } },
    });
    if (referral && referral.referralCode.userId !== expert.userId) {
      const claimed = await tx.referral.updateMany({
        where: {
          id: referral.id,
          referredUserId: payment.userId,
          status: "SIGNED_UP",
          signedUpAt: { gte: windowStart },
        },
        data: { ...qualifying, qualifyingAction: "FIRST_PAID_BOOKING" },
      });
      if (claimed.count === 1) {
        await recordBudgetSpend(tx, payment.welcomeDiscountPaise ?? 0, now);
      }
      if (claimed.count === 1 && cfg.referrerRewardPaise > 0) {
        // A referral reopened after an expert or platform cancellation revives its voided credit.
        const revived = await tx.referralCredit.updateMany({
          where: {
            userId: referral.referralCode.userId,
            referralId: referral.id,
            source: "REFERRAL_BONUS",
            state: "VOID",
            vestedAt: null,
            reversedAt: null,
            usedAmountPaise: 0,
          },
          data: {
            state: "PENDING",
            voidedAt: null,
            amountPaise: cfg.referrerRewardPaise,
            remainingAmountPaise: cfg.referrerRewardPaise,
            configVersion: cfg.version,
          },
        });
        if (revived.count === 0) {
          await tx.referralCredit.createMany({
            data: [
              {
                userId: referral.referralCode.userId,
                amountPaise: cfg.referrerRewardPaise,
                remainingAmountPaise: cfg.referrerRewardPaise,
                source: "REFERRAL_BONUS",
                referralId: referral.id,
                state: "PENDING",
                configVersion: cfg.version,
              },
            ],
            skipDuplicates: true,
          });
        }
      }
    }
  }

  if (cashPaise > 0) {
    await tx.referral.updateMany({
      where: {
        referredUserId: expert.userId,
        status: "SIGNED_UP",
        signedUpAt: { gte: windowStart },
        referralCode: { userId: { not: payment.userId } },
      },
      data: { ...qualifying, qualifyingAction: "FIRST_PAID_BOOKING_RECEIVED" },
    });
  }
}

/** Leaves the record the vest job retries from, in its own savepoint: this write must not undo the booking either. */
async function recordOwedReferralCapture(
  tx: Tx,
  paymentId: string,
): Promise<void> {
  await tx.$executeRaw`SAVEPOINT sp_referral_retry`;
  try {
    const { userId } = await tx.payment.findUniqueOrThrow({
      where: { id: paymentId },
      select: { userId: true },
    });
    await tx.idempotencyRecord.createMany({
      data: {
        scope: REFERRAL_RETRY_SCOPE,
        key: paymentId,
        userId,
        requestHash: paymentId,
        expiresAt: new Date(Date.now() + RETRY_KEPT_DAYS * DAY_MS),
      },
      skipDuplicates: true,
    });
    await tx.$executeRaw`RELEASE SAVEPOINT sp_referral_retry`;
  } catch (err) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_referral_retry`.catch(
      () => undefined,
    );
    reportSentryError(err, {
      subsystem: "referrals",
      op: "recordOwedReferralCapture",
      extra: { paymentId },
    });
  }
}

/**
 * The capture paths' entry: a referral fault must never undo a confirmed booking, so it
 * rolls back to its own savepoint and is retried by the vest job; a serialization failure or a lock timeout fails the whole capture.
 */
export async function recordReferralCaptureInSavepoint(
  tx: Tx,
  input: {
    paymentId: string;
    /** Resolved inside the savepoint so a lookup fault cannot fail the capture. */
    expertProfileId: () => Promise<string | null | undefined>;
  },
): Promise<void> {
  await tx.$executeRaw`SAVEPOINT sp_referral_capture`;
  try {
    const expertProfileId = await input.expertProfileId();
    if (expertProfileId) {
      await recordReferralCapture(tx, {
        paymentId: input.paymentId,
        expertProfileId,
      });
    }
    await tx.$executeRaw`RELEASE SAVEPOINT sp_referral_capture`;
  } catch (err) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT sp_referral_capture`.catch(
      () => undefined,
    );
    if (
      (err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2034") ||
      isLockTimeout(err)
    ) {
      throw err;
    }
    reportSentryError(err, {
      subsystem: "referrals",
      op: "recordReferralCapture",
      extra: { paymentId: input.paymentId },
    });
    await recordOwedReferralCapture(tx, input.paymentId);
  }
}
