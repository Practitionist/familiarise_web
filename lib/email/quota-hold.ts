import type { Prisma } from "@prisma/client";
import { UNSETTLED } from "@/lib/retry/provider-window";
import {
  CREDENTIAL_EMAIL_TYPES,
  QUOTA_HOLD_PREFIX,
  quotaRetryAt,
  type QuotaClass,
} from "./classify";

/** Rows and batches due a send at `now`; shared by the relay, its idle probe and the quota hold. */
export function retryDueWhere(
  now: Date,
): Prisma.EmailOutboxWhereInput & Prisma.EmailBatchOutboxWhereInput {
  return {
    OR: [
      {
        status: "PENDING",
        OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: now } }],
      },
      { status: "RETRY", nextRetryAt: { lte: now } },
    ],
  };
}

const QUOTA_ERROR_NAME: Record<QuotaClass, string> = {
  quota_daily: "daily_quota_exceeded",
  quota_monthly: "monthly_quota_exceeded",
};

/**
 * Defers every unsettled row due by the refusal, credential rows aside (the
 * relay dead-letters those without a send), to the quota reset in one write.
 */
export async function deferDueMail(
  db: {
    emailOutbox: {
      updateMany(
        args: Prisma.EmailOutboxUpdateManyArgs,
      ): Promise<Prisma.BatchPayload>;
    };
  },
  kind: QuotaClass,
  refusedAt: Date,
): Promise<number> {
  const { count } = await db.emailOutbox.updateMany({
    where: {
      status: UNSETTLED,
      emailType: { notIn: [...CREDENTIAL_EMAIL_TYPES] },
      AND: [retryDueWhere(refusedAt)],
    },
    data: {
      nextRetryAt: quotaRetryAt(kind, refusedAt),
      lastError: `${QUOTA_HOLD_PREFIX}${QUOTA_ERROR_NAME[kind]}: held until the sending quota resets`,
    },
  });
  return count;
}

/** The one read {@link mailHeldForQuota} makes; the Prisma client satisfies it. */
export interface HeldMailReader {
  emailOutbox: {
    findFirst(args: {
      where: Prisma.EmailOutboxWhereInput;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
}

/** One Resend account: while any unsettled row is held for quota, nothing new is sent ahead of it. */
export async function mailHeldForQuota(db: HeldMailReader): Promise<boolean> {
  const held = await db.emailOutbox.findFirst({
    where: { status: UNSETTLED, lastError: { startsWith: QUOTA_HOLD_PREFIX } },
    select: { id: true },
  });
  return held !== null;
}

/** The one ops-chat line a run posts when it held mail. */
export function quotaHoldNotice(held: number, until: Date): string {
  return `:hourglass: [email-outbox] Resend sending quota reached; ${held} email(s) held until ${until.toISOString()}`;
}
