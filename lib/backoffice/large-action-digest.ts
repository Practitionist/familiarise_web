import * as React from "react";
import type { Prisma } from "@prisma/client";

import LargeActionDigestEmail, {
  type LargeActionLine,
} from "@/emails/payments/LargeActionDigestEmail";
import { istDateKey, istDayStart } from "@/lib/compliance/ist-period";
import { withCronLock } from "@/lib/cron/with-cron-lock";
import { EMAIL_BUDGET_MS, SENDERS } from "@/lib/email/config";
import {
  attempt,
  stage,
  type RenderedEmail,
  type StagedEmail,
} from "@/lib/email/deliver";
import { LARGE_ACTION_DIGEST_EMAIL_TYPE } from "@/lib/email/delivery-policy";
import { loadEmailRecipients } from "@/lib/email/preferences";
import { prepareRecipientEmails } from "@/lib/email/send-to-recipients";
import { createRunReport, type SendFailure } from "@/lib/email/send-report";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import prisma from "@/lib/prisma";
import { STAFF_REFUND_PER_PAYMENT_PAISE } from "@/lib/support/staff-refund-limits";
import {
  needsTypedConfirm,
  TYPED_CONFIRM_THRESHOLD_PAISE,
} from "@/lib/ui/typed-confirm";
import { getAppUrl } from "@/lib/url";
import {
  formatCurrencyAmount,
  formatCurrencyAmountDroppingZeroFraction,
} from "@/utils/formatting";

export const LARGE_ACTION_DIGEST_JOB = "large-action-digest";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A day's money doors write far fewer rows; past this the email says the list is cut. */
const MAX_ROWS_READ = 1000;

type Json = Prisma.JsonValue | null;
type LogSides = { before: Json; after: Json };

/** A whole number of paise at `key` of one side of an ops-log row, else null. */
function paiseAt(side: Json, key: string): number | null {
  if (!side || typeof side !== "object" || Array.isArray(side)) return null;
  const value = side[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** What a recorded bank transfer moved; the same reference again moved nothing. */
const sentTransferPaise = ({ after }: LogSides): number | null =>
  sideAt(after, "status") === "replayed" ? null : paiseAt(after, "amountPaise");

/** The object at `key` of one side of an ops-log row, else null. */
function sideAt(side: Json, key: string): Json {
  return side && typeof side === "object" && !Array.isArray(side)
    ? (side[key] ?? null)
    : null;
}

function difference(minuend: number | null, subtrahend: number | null) {
  return minuend === null || subtrahend === null ? null : minuend - subtrahend;
}

const afterKey = (key: string) => (row: LogSides) => paiseAt(row.after, key);
const beforeKey = (key: string) => (row: LogSides) => paiseAt(row.before, key);

interface MoneyDoor {
  label: string;
  /** A refund over the STAFF per-payment limit is listed even under the large-action threshold. */
  refund?: true;
  amount: (row: LogSides) => number | null;
  /** How much of `amount` had not reached the payer when the row was written; absent where the row does not say. */
  pending?: (row: LogSides) => number | null;
}

/**
 * A whole-event refund sends some seats at once and owes the rest to the refund sweep, so its amount is what the
 * action committed. A row without `committedPaise` shows only what it sent.
 */
const eventRefundDoor = (summaryOf: (row: LogSides) => Json) =>
  ({
    refund: true,
    amount: (row) =>
      paiseAt(summaryOf(row), "committedPaise") ??
      paiseAt(summaryOf(row), "refundedPaise"),
    pending: (row) => paiseAt(summaryOf(row), "committedPendingPaise"),
  }) satisfies Omit<MoneyDoor, "label">;

/** Each money door's action, and where its ops-log row records the money it moved or committed. */
const MONEY_DOORS: Record<string, MoneyDoor> = {
  "refund.issue": {
    label: "Refund",
    refund: true,
    amount: afterKey("amountRefundedPaise"),
  },
  "refund.override": {
    label: "Refund at an override percentage",
    refund: true,
    amount: afterKey("amountRefundedPaise"),
  },
  "refund.unrecorded-share": {
    label: "Refund left to a person",
    refund: true,
    amount: afterKey("amountRefundedPaise"),
    pending: (row) =>
      sideAt(row.after, "status") === "PENDING"
        ? paiseAt(row.after, "amountRefundedPaise")
        : null,
  },
  "support.refund.review": {
    label: "Support refund",
    refund: true,
    amount: afterKey("movedPaise"),
  },
  "support.charge.waive": {
    label: "Member’s unpaid extra charge waived",
    refund: true,
    amount: afterKey("movedPaise"),
  },
  "appointment.cancel.platform": {
    label: "Platform cancel with refund",
    refund: true,
    amount: afterKey("movedPaise"),
  },
  "class.cancel-series": {
    label: "Class series cancelled",
    ...eventRefundDoor((row) => sideAt(row.after, "eventRefund")),
  },
  "refund.event": {
    label: "Whole class or webinar refunded",
    ...eventRefundDoor((row) => row.after),
  },
  "refund.parked-capture": {
    label: "Parked capture refunded to source",
    refund: true,
    // The digest counts INR only; a capture in another currency is in the audit log.
    amount: (row) =>
      sideAt(row.after, "currency") === "INR"
        ? paiseAt(row.after, "amountMinor")
        : null,
  },
  "wallet.refund_remaining": {
    label: "Wallet balance refunded",
    refund: true,
    // The balance moves only once Razorpay settles a refund, so it stands in only for a row without `committedPaise`.
    amount: (row) =>
      paiseAt(row.after, "committedPaise") ??
      difference(
        paiseAt(row.after, "startingBalancePaise"),
        paiseAt(row.after, "balanceAfterPaise"),
      ),
    pending: afterKey("committedPendingPaise"),
  },
  "payout.approve": {
    label: "Expert payout approved",
    amount: beforeKey("amountPaise"),
  },
  "payout.resolve-paid": {
    label: "Parked expert payout marked paid",
    amount: beforeKey("amountPaise"),
  },
  "payout.resolve-not-paid": {
    label: "Parked expert payout marked not paid",
    amount: beforeKey("amountPaise"),
  },
  "payouts.dailyCapBypass": {
    label: "Payout sent over the daily caps",
    amount: afterKey("amountPaise"),
  },
  "orgPayout.approve": {
    label: "Organisation payout co-approved",
    amount: beforeKey("amountPaise"),
  },
  "orgPayout.resolve-paid": {
    label: "Parked organisation payout marked paid",
    amount: beforeKey("amountPaise"),
  },
  "orgPayout.resolve-not-paid": {
    label: "Parked organisation payout marked not paid",
    amount: beforeKey("amountPaise"),
  },
  "wallet.adjust": {
    label: "Wallet adjusted",
    amount: (row) => {
      const paise = paiseAt(row.after, "amountPaise");
      return paise === null ? null : Math.abs(paise);
    },
  },
  "wallet.record-repayment": {
    label: "Bank transfer recorded for a lost top-up",
    amount: (row) =>
      difference(
        paiseAt(row.before, "owedPaise"),
        paiseAt(row.after, "owedPaise"),
      ),
  },
  "billing-account.update": {
    label: "Credit limit raised",
    amount: (row) =>
      difference(
        paiseAt(row.after, "creditLimitPaise"),
        paiseAt(row.before, "creditLimitPaise"),
      ),
  },
  "org-invoice.record-bank-transfer": {
    label: "Bank transfer recorded on an invoice",
    amount: afterKey("amountPaise"),
  },
  "org-invoice.void": {
    label: "Invoice voided",
    amount: afterKey("receivableWrittenOffPaise"),
  },
  "overage.settle-to-org": {
    label: "Overage settled to the organisation",
    amount: afterKey("accruedPaise"),
  },
  "referrals.credit.issue": {
    label: "Referral credit issued",
    amount: afterKey("amountPaise"),
  },
  "dispute.record-deduction": {
    label: "Dispute deduction recorded",
    amount: afterKey("deductedAmountPaise"),
  },
  "gatewayReceivable.settle": {
    label: "Money taken twice settled",
    amount: afterKey("amountPaise"),
  },
  "disputeFeeCredit.sent": {
    label: "Returned bank fee sent",
    amount: sentTransferPaise,
  },
  "invoiceCredit.sent": {
    label: "Unused invoice credit sent back",
    amount: sentTransferPaise,
  },
  "refund.sentByBank": {
    label: "Refund paid by bank",
    refund: true,
    amount: sentTransferPaise,
  },
  "expertDebt.writeOff": {
    label: "Expert debt written off",
    amount: (row) =>
      difference(
        paiseAt(row.before, "owedPaise"),
        paiseAt(row.after, "owedPaise"),
      ),
  },
  "expertDebt.repay": {
    label: "Expert debt repayment recorded",
    amount: (row) =>
      difference(
        paiseAt(row.before, "owedPaise"),
        paiseAt(row.after, "owedPaise"),
      ),
  },
};

const rupees = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** What the digest lists, as its email says it. */
export const LARGE_ACTION_SCOPE = `Every money action of ${rupees(TYPED_CONFIRM_THRESHOLD_PAISE)} or more, and every refund above ${rupees(STAFF_REFUND_PER_PAYMENT_PAISE)}`;

/** The ops-log actions the digest reads. */
export const LARGE_ACTION_DOORS: readonly string[] = Object.keys(MONEY_DOORS);

/** Money at or above the typed-confirm threshold, or a refund above the STAFF per-payment limit. */
export function largeActionAmountPaise(
  row: { action: string } & LogSides,
): number | null {
  const door: MoneyDoor | undefined = MONEY_DOORS[row.action];
  if (!door) return null;
  const paise = door.amount(row);
  if (paise === null || paise <= 0) return null;
  const large =
    needsTypedConfirm(paise) ||
    (door.refund === true && paise > STAFF_REFUND_PER_PAYMENT_PAISE);
  return large ? paise : null;
}

/** The IST day before the one holding `now`: its key and its bounds. */
export function previousIstDay(now: Date): {
  key: string;
  start: Date;
  end: Date;
} {
  const end = istDayStart(now);
  const start = new Date(end.getTime() - DAY_MS);
  return { key: istDateKey(start), start, end };
}

/** What a gateway door recorded, in words; nothing for a success with nothing pending or a door that records none. */
function outcomeOf(
  row: { action: string } & LogSides,
  paise: number,
): string | null {
  const status = sideAt(row.after, "status");
  if (status === "FAILED") return "failed";
  if (status === "REQUESTED") return "outcome not recorded";
  const pending = MONEY_DOORS[row.action].pending?.(row) ?? 0;
  if (pending <= 0) return null;
  return pending >= paise
    ? "still pending"
    : `${formatCurrencyAmount(pending, "INR")} of it still pending`;
}

/** The day's large money actions from the ops log, oldest first. */
export async function readLargeActions(day: {
  start: Date;
  end: Date;
}): Promise<{ lines: LargeActionLine[]; truncated: boolean }> {
  const rows = await prisma.opsActionLog.findMany({
    where: {
      action: { in: [...LARGE_ACTION_DOORS] },
      createdAt: { gte: day.start, lt: day.end },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: MAX_ROWS_READ + 1,
    select: {
      id: true,
      createdAt: true,
      action: true,
      actorRole: true,
      targetKind: true,
      targetId: true,
      reason: true,
      before: true,
      after: true,
      actor: { select: { name: true } },
    },
  });
  const lines = rows.slice(0, MAX_ROWS_READ).flatMap((row) => {
    const paise = largeActionAmountPaise(row);
    if (paise === null) return [];
    return [
      {
        id: row.id,
        time: formatOperatorInstant(row.createdAt, "time"),
        label: MONEY_DOORS[row.action].label,
        amount: formatCurrencyAmount(paise, "INR"),
        operator: `${row.actor?.name ?? "A removed operator"}, ${row.actorRole.toLowerCase()}`,
        target: `${row.targetKind} ${row.targetId}`,
        reason: row.reason.slice(0, 200),
        outcome: outcomeOf(row, paise),
      },
    ];
  });
  return { lines, truncated: rows.length > MAX_ROWS_READ };
}

export interface LargeActionDigestResult {
  day: string;
  actions: number;
  /** Admins mailed this run. */
  sent: number;
  /** Admins whose digest for the day already has an outbox row. */
  alreadySent: number;
  /** Admins left for a run by hand that day: a render or a staging that left no outbox row. */
  failed: number;
}

/** The entity every digest row for one IST day carries; a re-run finds them by it. */
export function largeActionDigestRef(dayKey: string): string {
  return `${LARGE_ACTION_DIGEST_JOB}:${dayKey}`;
}

/**
 * Emails every active ADMIN the previous IST day's large money actions, once per
 * admin and day: an admin whose digest row exists is skipped, and a day with nothing
 * to list and nothing unread sends nothing.
 */
export function runLargeActionDigest(
  now: Date = new Date(),
): Promise<LargeActionDigestResult> {
  return withCronLock("large-action-digest", { failMode: "closed" }, () =>
    sendLargeActionDigest(now),
  );
}

async function sendLargeActionDigest(
  now: Date,
): Promise<LargeActionDigestResult> {
  const day = previousIstDay(now);
  const result: LargeActionDigestResult = {
    day: day.key,
    actions: 0,
    sent: 0,
    alreadySent: 0,
    failed: 0,
  };
  const { lines, truncated } = await readLargeActions(day);
  result.actions = lines.length;
  // A read cut at its bound may have missed a large action, so it is still mailed, as incomplete.
  if (lines.length === 0 && !truncated) return result;

  const entityRef = largeActionDigestRef(day.key);
  const [admins, staged] = await Promise.all([
    prisma.user.findMany({
      where: { role: "ADMIN", banned: false },
      select: { id: true },
    }),
    prisma.emailOutbox.findMany({
      where: { emailType: LARGE_ACTION_DIGEST_EMAIL_TYPE, entityRef },
      select: { deliveryUserId: true },
    }),
  ]);
  const done = new Set(staged.map((row) => row.deliveryUserId));
  const owed = admins.map((a) => a.id).filter((id) => !done.has(id));
  result.alreadySent = admins.length - owed.length;

  const auditUrl = `${getAppUrl()}/dashboard/admin/money/audit?since=${day.key}&until=${day.key}`;
  const subject =
    lines.length > 0
      ? `${lines.length} large money ${lines.length === 1 ? "action" : "actions"} on ${day.key}`
      : `Large money actions on ${day.key}: list incomplete`;
  const prepared = await prepareRecipientEmails(
    {
      recipients: await loadEmailRecipients(owed, null),
      emailType: LARGE_ACTION_DIGEST_EMAIL_TYPE,
      from: SENDERS.ops,
      entityRef,
      subject: () => subject,
      render: (r) =>
        React.createElement(LargeActionDigestEmail, {
          recipientName: r.name?.trim() || "there",
          title: subject,
          dayKey: day.key,
          scope: LARGE_ACTION_SCOPE,
          lines,
          truncated,
          auditUrl,
        }),
    },
    { reportToSentry: false },
  );
  result.failed = prepared.failed;
  // Every admin's row is staged before the first provider call: the row is the day's
  // record, so a slow provider or a stopped worker leaves only sends, which the relay makes.
  let firstError: unknown = null;
  const owedRows: { row: StagedEmail; message: RenderedEmail }[] = [];
  for (const message of prepared.messages) {
    // Counted here and reported once for the run.
    const row = await stage(message, LARGE_ACTION_DIGEST_EMAIL_TYPE, {
      entityRef,
      quiet: true,
    });
    if (row) owedRows.push({ row, message });
    else {
      result.failed += 1;
      firstError ??= new Error("Large-action digest could not be staged");
    }
  }
  // One report for the run: messages not rendered or staged, failed sends, and a quota line a send crossed.
  const report = createRunReport();
  const sendFailures: SendFailure[] = [];
  for (const { row, message } of owedRows) {
    const outcome = await attempt(
      row,
      message,
      LARGE_ACTION_DIGEST_EMAIL_TYPE,
      {
        budgetMs: EMAIL_BUDGET_MS.JOB,
        report,
      },
    );
    if (outcome.success) result.sent += 1;
    else if (outcome.failure) sendFailures.push(outcome.failure);
  }
  if (result.failed > 0) {
    const first =
      firstError ?? new Error("Large-action digest could not be rendered");
    report.add({
      message: `${LARGE_ACTION_DIGEST_JOB}: ${result.failed} digest(s) not rendered or staged: ${first instanceof Error ? first.message : String(first)}`,
      fingerprint: [LARGE_ACTION_DIGEST_JOB, "not_staged"],
      emailType: LARGE_ACTION_DIGEST_EMAIL_TYPE,
      rank: 5,
      extra: { day: day.key, failed: result.failed },
    });
  }
  report.addFailures(LARGE_ACTION_DIGEST_EMAIL_TYPE, sendFailures);
  report.flush();
  return result;
}
