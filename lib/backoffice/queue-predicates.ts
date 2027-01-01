import type { DisputeStatus, ErasureStatus, Prisma } from "@prisma/client";

import { HELD_PRE_LAUNCH } from "@/lib/email/held";
import { EXPECTED_REFUSAL_PREFIXES } from "@/lib/email/replay-policy";
import {
  AUTO_REFUND_STUCK_PREFIX,
  MANUAL_RECOVERY_PREFIX,
  REFUND_STATUSES_RETURNING_MONEY,
  unreturnedCaptureWhere,
} from "@/lib/payments/webhooks/auto-refund-marker";

/**
 * The `where` behind every back-office queue, shared by the page's own route
 * and `/api/backoffice/nav-counts`, so a badge or a Home tile can never count
 * a different set than the page it opens. Pure: no Prisma client.
 */

// ── Support ─────────────────────────────────────────────────────────────

// The Support inbox (tickets + not-yet-escalated conversations) owns its
// builders in lib/support/inbox-query.ts; the badge reads them through
// `inboxBadgeCountReads` (lib/support/case-read.ts).

// ── Moderation ──────────────────────────────────────────────────────────

export const PENDING_REPORT_WHERE: Prisma.ModerationReportWhereInput = {
  status: "PENDING",
};

/** A product report nobody has answered; a takedown answers every one on its product. */
export const OPEN_PRODUCT_REPORT_WHERE: Prisma.DigitalProductReportWhereInput =
  { resolvedAt: null };

/** A product with an open report: one row of the Products tab's reported view, and one in its badge and tile. */
export const REPORTED_PRODUCT_WHERE: Prisma.DigitalProductWhereInput = {
  reports: { some: OPEN_PRODUCT_REPORT_WHERE },
};

// ── Verification ────────────────────────────────────────────────────────

export const PENDING_EXPERT_VERIFICATION_WHERE: Prisma.ExpertProfileVerificationWhereInput =
  { status: "PENDING" };

/** Waiting on us: submitted, not verified, and not bounced back to the owner. */
export const ORG_AWAITING_VERIFICATION_WHERE: Prisma.OrganizationWhereInput = {
  status: "PENDING_VERIFICATION",
  verificationRejectedAt: null,
};

// ── Blog ────────────────────────────────────────────────────────────────

export const PENDING_BLOG_SUBMISSION_WHERE: Prisma.BlogSubmissionWhereInput = {
  status: "SUBMITTED",
};

// ── Money ───────────────────────────────────────────────────────────────

/** Disputes still in proceedings (a response or a verdict is outstanding). */
export const OPEN_DISPUTE_STATUSES: DisputeStatus[] = [
  "WARNING_NEEDS_RESPONSE",
  "NEEDS_RESPONSE",
  "UNDER_REVIEW",
];
export const OPEN_DISPUTE_WHERE: Prisma.DisputeWhereInput = {
  status: { in: OPEN_DISPUTE_STATUSES },
};
/** Open disputes still waiting on our response; their respond-by date is the deadline. */
export const RESPONSE_DUE_DISPUTE_STATUSES: DisputeStatus[] =
  OPEN_DISPUTE_STATUSES.filter((s) => s !== "UNDER_REVIEW");

/** Captures parked for manual recovery and not returned; the Backlog queue and its gauge read this. */
export const PARKED_CAPTURE_WHERE: Prisma.PaymentWhereInput = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
  description: { startsWith: MANUAL_RECOVERY_PREFIX },
  ...unreturnedCaptureWhere,
};

/** A captured top-up still uncredited this long after capture is stuck, past the sweep's own grace. */
export const UNCREDITED_TOPUP_GRACE_MS = 5 * 60_000;

/** Top-ups the gateway captured that never reached the wallet, at any age, until the sweep sees the capture refunded in full. */
export function uncreditedTopUpWhere(now: Date): Prisma.WalletTopUpWhereInput {
  return {
    status: { in: ["PENDING", "FAILED"] },
    gatewayPaymentId: { not: null },
    capturedAt: { lt: new Date(now.getTime() - UNCREDITED_TOPUP_GRACE_MS) },
    captureRefundedAt: null,
  };
}

/** Captures whose automatic refund gave up and waits for an operator, until a refund is pending or paid. */
export const STUCK_AUTO_REFUND_WHERE: Prisma.PaymentWhereInput = {
  paymentStatus: "SUCCEEDED",
  deletedAt: null,
  description: { startsWith: AUTO_REFUND_STUCK_PREFIX },
  refunds: { none: { status: { in: REFUND_STATUSES_RETURNING_MONEY } } },
};

/** The queue's order; the gauge reads its first row. */
export const parkedCaptureOrder = (
  order: Prisma.SortOrder,
): Prisma.PaymentOrderByWithRelationInput[] => [
  { createdAt: order },
  { id: order },
];

/** A parked capture waits from its capture. */
export const parkedCaptureSince = (p: {
  capturedAt: Date | null;
  createdAt: Date;
}): Date => p.capturedAt ?? p.createdAt;

// Payouts: `payoutListWhere({ status: "PENDING" })` in
// lib/api/operators/payouts.ts, the builder of the Payouts list, which opens on that set.

/** Referral rewards stopped before they vest, waiting for an admin to release or void them. */
export const HELD_REFERRAL_WHERE: Prisma.ReferralWhereInput = {
  status: "HELD",
};

/** Organisation invoices marked overdue; the Overdue line and the list it opens read this. */
export const OVERDUE_ORG_INVOICE_WHERE: Prisma.OrganizationInvoiceWhereInput = {
  status: "OVERDUE",
};

// Sessions waiting for a decision: `needsHumanWhere(now)` in lib/booking/misses.ts.

// ── Compliance ──────────────────────────────────────────────────────────

/** Erasure requests with a DPDP clock still running. */
export const OPEN_ERASURE_STATUSES: ErasureStatus[] = [
  "PENDING",
  "IN_PROGRESS",
];
export const OPEN_ERASURE_WHERE: Prisma.ErasureRequestWhereInput = {
  status: { in: OPEN_ERASURE_STATUSES },
};

/** DPDP: the Board must hear of a breach within 72 hours of detection. */
export const BREACH_REPORTING_DEADLINE_HOURS = 72;

/** Our own target for settling an erasure request, counted from when it was opened; not a legal deadline. */
export const ERASURE_TARGET_DAYS = 30;

/** A breach with a notification step still open: the Board's or the affected people's. */
export const OPEN_BREACH_WHERE: Prisma.DataBreachWhereInput = {
  OR: [{ reportedAt: null }, { principalsNotifiedAt: null }],
};

/**
 * Emails every retry gave up on; only an operator replays them. Pre-launch holds
 * and policy/suppression refusals are expected, not failures. `lastError: null`
 * stays in: SQL `<>` and `NOT LIKE` drop NULLs.
 */
export const DEAD_LETTER_EMAIL_WHERE: Prisma.EmailOutboxWhereInput = {
  status: "DEAD_LETTER",
  OR: [
    { lastError: null },
    {
      lastError: { not: HELD_PRE_LAUNCH },
      NOT: EXPECTED_REFUSAL_PREFIXES.map((prefix) => ({
        lastError: { startsWith: prefix },
      })),
    },
  ],
};

/** Bell dead-letter reasons that record a deliberate skip, not a delivery failure: an opt-out, or a time-bound bell past its moment. */
const EXPECTED_BELL_DEAD_LETTER_PREFIXES = ["policy:", "expired:"] as const;

export function isExpectedBellDeadLetter(
  lastError: string | null | undefined,
): boolean {
  return EXPECTED_BELL_DEAD_LETTER_PREFIXES.some(
    (prefix) => lastError?.startsWith(prefix) ?? false,
  );
}

/** Bells that need an operator: every dead letter except the expected skips. */
export const DEAD_LETTER_BELL_WHERE: Prisma.NotificationOutboxWhereInput = {
  status: "DEAD_LETTER",
  OR: [
    { lastError: null },
    {
      NOT: EXPECTED_BELL_DEAD_LETTER_PREFIXES.map((prefix) => ({
        lastError: { startsWith: prefix },
      })),
    },
  ],
};
