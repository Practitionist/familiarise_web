/**
 * Mints the consumer tax invoice for SUCCEEDED payments the capture path left
 * un-invoiced (a crash after commit), at any age. While the platform is
 * unregistered it mints nothing.
 */

import { randomInt } from "node:crypto";

import type { Prisma } from "@prisma/client";

import { firstIdAt } from "@/lib/ids/new-id";
import prisma from "@/lib/prisma";
import {
  GST_UNREGISTERED_SKIP,
  reportConfigSkip,
  type ConfigSkip,
} from "@/lib/cron/config-skip";
import { startDeadline, untilAborted } from "@/lib/cron/run-deadline";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { isUniqueViolationOn } from "@/lib/db/unique-violation";
import { createRunFailureReporter } from "@/lib/observability/run-failures";
import {
  CONSUMER_INVOICEABLE_PAYMENT_WHERE,
  CREDIT_NOTE_REFUND_STATUSES,
  mintConsumerInvoice,
} from "@/lib/payments/billing/consumer-invoice";
import {
  assertSalesCanBeJudged,
  taxablePaymentWhere,
} from "@/lib/payments/go-live";
import { platformSupplierForJob } from "@/lib/pdf/supplier";

/** Leaves the capture path's own post-commit mint time to land first. */
const CAPTURE_GRACE_MS = 15 * 60 * 1000;

export interface HealConsumerInvoicesResult {
  scanned: number;
  minted: number;
  /** Payments the mint declined, such as a zero-value supply. */
  declined: number;
  failed: number;
  skipped?: ConfigSkip;
}

/**
 * Bounded slice: payments are read from a random id pivot and wrap around, so
 * rows the mint keeps declining cannot starve the rest of the cohort.
 */
export async function healConsumerInvoices(opts: {
  limit: number;
  startedAt?: number;
  now?: Date;
  pivot?: string;
}): Promise<HealConsumerInvoicesResult> {
  // An unset GSTIN skips before any row is read; a malformed or wrong-state one throws.
  if (!platformSupplierForJob()) {
    const skipped = GST_UNREGISTERED_SKIP;
    reportConfigSkip("heal-consumer-invoices", skipped);
    return { scanned: 0, minted: 0, declined: 0, failed: 0, skipped };
  }
  assertSalesCanBeJudged();
  // Fail-closed: every mint takes a number from the gapless Rule 46 series.
  return withCronLock(
    "heal-consumer-invoices",
    { failMode: "closed" },
    async ({ signal }) => {
      const now = opts.now ?? new Date();
      const pastDeadline = untilAborted(startDeadline(opts.startedAt), signal);
      const ids = await readCohort(now, opts.limit, opts.pivot);
      const failures = createRunFailureReporter("payments");
      const result: HealConsumerInvoicesResult = {
        scanned: ids.length,
        minted: 0,
        declined: 0,
        failed: 0,
      };
      for (const paymentId of ids) {
        if (pastDeadline()) break;
        try {
          // The mint re-checks refunds inside this transaction before taking a number.
          const { consumerInvoiceId } = await prisma.$transaction((tx) =>
            mintConsumerInvoice(tx, { paymentId }),
          );
          if (consumerInvoiceId) result.minted += 1;
          else result.declined += 1;
        } catch (error) {
          // The capture path minted it first; the loser's number rolled back with it.
          if (isUniqueViolationOn(error, "paymentId")) continue;
          result.failed += 1;
          failures.add("consumer-invoice.heal", error, { paymentId });
        }
      }
      failures.flush();
      return result;
    },
  );
}

/** A v7 id at a random instant between the oldest payment to heal and now, so the pivot lands among the cohort's ids. */
function randomPivot(oldest: Date, now: Date): string {
  const spanMs = Math.max(1, now.getTime() - oldest.getTime());
  return firstIdAt(now.getTime() - randomInt(Math.min(spanMs, 2 ** 48 - 1)));
}

async function readCohort(
  now: Date,
  limit: number,
  pivotGiven: string | undefined,
): Promise<string[]> {
  const where = {
    ...CONSUMER_INVOICEABLE_PAYMENT_WHERE,
    AND: [taxablePaymentWhere()],
    paymentStatus: "SUCCEEDED",
    deletedAt: null,
    consumerInvoice: null,
    // A refunded supply needs its invoice and credit note together; ops mint those.
    refunds: { none: { status: { in: CREDIT_NOTE_REFUND_STATUSES } } },
    updatedAt: { lt: new Date(now.getTime() - CAPTURE_GRACE_MS) },
  } satisfies Prisma.PaymentWhereInput;
  let pivot = pivotGiven;
  if (pivot === undefined) {
    const oldest = await prisma.payment.findFirst({
      where,
      select: { createdAt: true },
      orderBy: { createdAt: "asc" },
    });
    if (!oldest) return [];
    pivot = randomPivot(oldest.createdAt, now);
  }
  const read = (id: { gte: string } | { lt: string }, take: number) =>
    prisma.payment.findMany({
      where: { ...where, id },
      select: { id: true },
      orderBy: { id: "asc" },
      take,
    });
  const head = await read({ gte: pivot }, limit);
  const tail =
    head.length < limit ? await read({ lt: pivot }, limit - head.length) : [];
  return [...head, ...tail].map((p) => p.id);
}
