/**
 * Dispute state-machine guard (#776).
 *
 * The gateway dispute webhook used to write `Dispute.status` unconditionally, so
 * a delayed/out-of-order delivery (or a manual resend) could record an illegal
 * transition — most importantly re-driving a TERMINAL dispute (WON/LOST/
 * CHARGE_REFUNDED), which re-runs the lost-dispute side effects (earnings→REFUNDED,
 * `applyOrgChargeback`). Money is already protected by ledger idempotency, but the
 * state model + audit trail are not. This guard keeps the machine honest.
 *
 * Transitions mirror Stripe/Razorpay dispute lifecycles: early-fraud WARNING_*
 * states can escalate into a real dispute (NEEDS_RESPONSE), which moves to
 * UNDER_REVIEW and then a terminal verdict. Terminal states are final.
 */
import type { DisputeStatus, Prisma } from "@prisma/client";
import { z } from "zod";

/** Verdicts that must never transition again. */
export const TERMINAL_DISPUTE_STATUSES: DisputeStatus[] = [
  "WON",
  "LOST",
  "CHARGE_REFUNDED",
  "CLOSED",
];

/** The needs-human finding a figure raises against a settlement an earlier runtime booked on another amount. */
export const DISPUTE_FIGURE_MISMATCH_PREFIX = "dispute-figure-mismatch:";

/** The decision stamp a write moving a dispute to `status` carries: only a verdict sets it, once. */
export function decidedStamp(
  status: DisputeStatus,
  now: Date = new Date(),
): { decidedAt?: Date } {
  return TERMINAL_DISPUTE_STATUSES.includes(status) ? { decidedAt: now } : {};
}

/**
 * #1019 — statuses that must NOT block an app refund or an appointment mutation.
 * The terminal verdicts plus WARNING_CLOSED: a closed early-fraud warning is
 * treated as resolved (handleDisputeUpdated already releases held earnings on
 * it). It can re-escalate to NEEDS_RESPONSE later, but the refundable
 * computation nets a subsequent LOST/CHARGE_REFUNDED at that point, so a
 * resolved warning must not strand a legitimate refund or freeze the
 * appointment. Active warnings (WARNING_NEEDS_RESPONSE / WARNING_UNDER_REVIEW)
 * are deliberately absent — those still block while under review.
 */
export const DISPUTE_INACTIVE_FOR_GATING: DisputeStatus[] = [
  ...TERMINAL_DISPUTE_STATUSES,
  "WARNING_CLOSED",
];

/** Verdicts against the platform: what the bank took is in the recorded figure. */
export const SETTLED_AGAINST: DisputeStatus[] = [
  "LOST",
  "CHARGE_REFUNDED",
  "CLOSED",
];

/**
 * A dispute keeps the booking it was raised on frozen while it is live, and
 * after a verdict against the platform until its deducted figure is known:
 * only the figure decides the booking.
 */
export const BOOKING_FROZEN_DISPUTE_WHERE = {
  OR: [
    { status: { notIn: DISPUTE_INACTIVE_FOR_GATING } },
    {
      status: { in: SETTLED_AGAINST },
      deductedAmountPaise: null,
    },
  ],
} satisfies Prisma.DisputeWhereInput;

/** The row form of {@link BOOKING_FROZEN_DISPUTE_WHERE}. */
export function disputeKeepsBookingFrozen(dispute: {
  status: DisputeStatus;
  deductedAmountPaise: number | null;
}): boolean {
  return (
    !DISPUTE_INACTIVE_FOR_GATING.includes(dispute.status) ||
    (SETTLED_AGAINST.includes(dispute.status) &&
      dispute.deductedAmountPaise === null)
  );
}

/** Allowed forward transitions. Same-status is handled separately (idempotent). */
const ALLOWED: Record<DisputeStatus, DisputeStatus[]> = {
  WARNING_NEEDS_RESPONSE: [
    "WARNING_UNDER_REVIEW",
    "WARNING_CLOSED",
    "NEEDS_RESPONSE",
  ],
  WARNING_UNDER_REVIEW: ["WARNING_CLOSED", "NEEDS_RESPONSE"],
  // A closed early-warning can still escalate into a formal dispute later.
  WARNING_CLOSED: ["NEEDS_RESPONSE"],
  NEEDS_RESPONSE: ["UNDER_REVIEW", "WON", "LOST", "CHARGE_REFUNDED", "CLOSED"],
  UNDER_REVIEW: ["NEEDS_RESPONSE", "WON", "LOST", "CHARGE_REFUNDED", "CLOSED"],
  // Terminal verdicts — no outgoing transitions. CLOSED is Razorpay's
  // ended-without-verdict terminal (refund issued / details provided).
  WON: [],
  LOST: [],
  CHARGE_REFUNDED: [],
  CLOSED: [],
};

/**
 * True when `from → to` is a legal dispute transition. Same-status returns true
 * (idempotent), but callers should short-circuit on equality to avoid re-running
 * resolution side effects on a webhook redelivery.
 */
/**
 * #677/PM-37 — evidence-submission deadline guard. Status-blind on purpose:
 * the route's terminal-status gate handles WON/LOST separately; this only
 * answers "is the evidence window still open". Null dueAt (deadline unknown)
 * never blocks — Stripe's own rejection remains the backstop.
 */
export interface EvidenceDeadlineInput {
  status: string;
  dueAt: Date | null;
  nowMs: number;
}

export function evidenceDeadlinePassed(input: EvidenceDeadlineInput): boolean {
  return !!input.dueAt && input.dueAt.getTime() < input.nowMs;
}

/** Why the Razorpay evidence door refuses a dispute. */
export type EvidenceRefusalCode =
  "NOT_RAZORPAY" | "EVIDENCE_DEADLINE_PASSED" | "DISPUTE_NOT_OPEN";

/** Null when the evidence door takes this dispute; the door and the list banner both read it. */
export function evidenceRefusal(
  dispute: {
    status: string;
    paymentGateway: string;
    dueAt: Date | null;
  },
  nowMs: number,
): EvidenceRefusalCode | null {
  if (dispute.paymentGateway !== "RAZORPAY") return "NOT_RAZORPAY";
  if (evidenceDeadlinePassed({ ...dispute, nowMs })) {
    return "EVIDENCE_DEADLINE_PASSED";
  }
  if (dispute.status !== "NEEDS_RESPONSE") return "DISPUTE_NOT_OPEN";
  return null;
}

/** Razorpay's first-round phases; any other phase re-challenges a decided dispute. */
const FIRST_ROUND_DISPUTE_PHASES = new Set([
  "fraud",
  "retrieval",
  "chargeback",
]);

/**
 * True when an event on a terminal dispute reports another status (or an
 * unmapped one) or a phase past the first round; a same-status redelivery is not.
 */
export function isTerminalDisputeChange(
  stored: DisputeStatus,
  incoming: DisputeStatus | null,
  phase: string | null | undefined,
): boolean {
  if (!TERMINAL_DISPUTE_STATUSES.includes(stored)) return false;
  if (incoming !== stored) return true;
  return !!phase && !FIRST_ROUND_DISPUTE_PHASES.has(phase.toLowerCase());
}

export function isLegalDisputeTransition(
  from: DisputeStatus,
  to: DisputeStatus,
): boolean {
  if (from === to) return true;
  if (TERMINAL_DISPUTE_STATUSES.includes(from)) return false;
  return ALLOWED[from]?.includes(to) ?? false;
}

/**
 * Collapse a raw gateway dispute status (Razorpay/Stripe vocabulary) onto
 * our DisputeStatus enum. Lives next to the transition guard so the mapping
 * and the machine evolve together (and stay unit-testable without the
 * webhook module graph).
 */
export function mapDisputeStatus(status: string): DisputeStatus | null {
  switch (status.toLowerCase()) {
    case "warning_needs_response":
      return "WARNING_NEEDS_RESPONSE";
    case "warning_under_review":
      return "WARNING_UNDER_REVIEW";
    case "warning_closed":
      return "WARNING_CLOSED";
    // Razorpay opens a dispute as `open`; it is the same live state as
    // Stripe's needs_response on our machine.
    case "open":
    case "needs_response":
      return "NEEDS_RESPONSE";
    case "under_review":
      return "UNDER_REVIEW";
    case "charge_refunded":
      return "CHARGE_REFUNDED";
    case "won":
      return "WON";
    case "lost":
      return "LOST";
    // Razorpay `closed` is its own terminal: proceedings ended without a
    // win/loss verdict (refund issued or details provided). Without this
    // case it fell to `default` and a resolved dispute re-entered
    // NEEDS_RESPONSE — or was rejected as a backward transition and never
    // reached a terminal state.
    case "closed":
      return "CLOSED";
    // An unmapped status must not silently coerce into a live state — the
    // update path skips it (a coerced NEEDS_RESPONSE could mis-advance a
    // warning-cluster dispute); the create path falls back to the
    // protective NEEDS_RESPONSE hold explicitly at the call site.
    default:
      return null;
  }
}

/**
 * What a status records as taken by the bank, never above the disputed amount.
 * A verdict in the platform's favour took nothing: 0. A closure records the
 * reported figure, 0 included. A loss records a reported figure above 0; with
 * 0 or none it settles on the disputed amount and the figure is not known.
 * Null is "not known" on a terminal status and "not decided" on a live one.
 */
export function recordedDeductionPaise(
  status: DisputeStatus,
  disputedPaise: number,
  reportedPaise: number | null,
): number | null {
  switch (status) {
    case "WON":
    case "WARNING_CLOSED":
      return 0;
    case "LOST":
    case "CHARGE_REFUNDED":
      return reportedPaise !== null && reportedPaise > 0
        ? Math.min(reportedPaise, disputedPaise)
        : null;
    case "CLOSED":
      return reportedPaise === null
        ? null
        : Math.min(Math.max(0, reportedPaise), disputedPaise);
    default:
      return null;
  }
}

const evidenceDraftSchema = z.object({ action: z.literal("draft") });

/** A Razorpay evidence draft: `evidence` parses as `{ action: "draft" }` and nothing was submitted. */
export function isRazorpayEvidenceDraft(dispute: {
  evidence?: unknown;
  evidenceSubmittedAt?: string | null;
}): boolean {
  return (
    !dispute.evidenceSubmittedAt &&
    evidenceDraftSchema.safeParse(dispute.evidence).success
  );
}
