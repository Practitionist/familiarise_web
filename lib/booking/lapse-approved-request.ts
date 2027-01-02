import {
  flushBackupInterestNotices,
  stageNoticesForAppointmentHolds,
  type StagedBackupInterestNotices,
} from "@/lib/booking/backup-interest";
import prisma, { type Tx } from "@/lib/prisma";
import {
  AppointmentStatus,
  OccurrenceCompletionStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import { Refusal } from "@/lib/errors/refusal";
import { knowsRequest, requestGone } from "@/lib/booking/knows-booking";
import { isNamedExpertOfPlan } from "@/lib/enterprise/membership-guards";
import {
  UNPAID_CONSULTATION,
  UNPAID_MENTORSHIP,
} from "@/lib/booking/approve-request";
import { SLOT_TRANSITION_TX_OPTIONS } from "@/lib/booking/slot-release";
import { notifyLearnerRequestExpired } from "@/lib/booking/expiry-notices";
import {
  transitionConsultationRequest,
  transitionOccurrenceCompletion,
  transitionMentorshipRequest,
} from "@/lib/booking/transitions";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import { declineOpenReschedules } from "@/lib/booking/reschedule-decline";
import {
  expirePendingPaymentsInTx,
  type GatewayCancel,
} from "@/lib/booking/pending-payment-expiry";
import {
  REQUEST_AGAIN_NOTE,
  REQUESTED_AGAIN_REASON,
} from "@/lib/booking/request-again-rules";

/**
 * #1775 — one approved-but-unpaid request lapsing, whoever asks for it: the
 * 7-day sweep (`PAYMENT_LAPSED`), the expert's Withdraw
 * (`WITHDRAWN_BY_EXPERT`) or the learner's Request again
 * (`REQUESTED_AGAIN`). The request CAS carries the money predicate in
 * its WHERE, so a capture that already flipped the row through the single
 * writer matches zero rows and nothing below runs. The open pay order is
 * tombstoned by status — Razorpay orders cannot be voided, and a capture that
 * lands on an EXPIRED Payment takes the handler's `captured_after_release`
 * refund arm — and the tentative holds are released by status, never deleted.
 *
 * The two reasons SHARE this body but not their terminal word. A window that
 * ran out is EXPIRED. An expert deliberately taking back a live, still-payable
 * approval is a party with standing ending a booking, which is CANCELLED —
 * reporting it as EXPIRED told the buyer "Expired" on a badge whose own reason
 * string said "The expert withdrew the approval". REJECTED is the expert
 * *declining*, which this is not, so CANCELLED is the only honest third option.
 */
export type LapseReason =
  | "PAYMENT_LAPSED"
  | "WITHDRAWN_BY_EXPERT"
  | "TOO_CLOSE_TO_PAY"
  | typeof REQUESTED_AGAIN_REASON
  | "EXPERT_UNAVAILABLE";

/**
 * The terminal status each reason earns. EXPIRED is reserved for a lapsed
 * window (doctrine rule 6); WITHDRAWN_BY_EXPERT is a deliberate act and is
 * CANCELLED. Both are legal from APPROVED_PENDING_PAYMENT — the map's
 * CANCELLABLE_FROM includes it — so this chooses a word, never a new edge.
 */
const LAPSED_TO: Record<LapseReason, AppointmentStatus> = {
  PAYMENT_LAPSED: AppointmentStatus.EXPIRED,
  WITHDRAWN_BY_EXPERT: AppointmentStatus.CANCELLED,
  // The pay window closed before it could open: a window that ran out.
  TOO_CLOSE_TO_PAY: AppointmentStatus.EXPIRED,
  // The learner closes a window that already ran out before requesting again.
  [REQUESTED_AGAIN_REASON]: AppointmentStatus.EXPIRED,
  // The expert takes no bookings (moderation rejected them): the unpaid link can no longer be paid.
  EXPERT_UNAVAILABLE: AppointmentStatus.EXPIRED,
};

/** The engagement-reversal note each reason leaves on the organisation's usage row. */
const LAPSE_NOTE: Record<LapseReason, string> = {
  PAYMENT_LAPSED: "Approved request lapsed unpaid",
  WITHDRAWN_BY_EXPERT: "Approval withdrawn by the expert before payment",
  TOO_CLOSE_TO_PAY: "Approval released: too close to the session to pay",
  [REQUESTED_AGAIN_REASON]: REQUEST_AGAIN_NOTE,
  EXPERT_UNAVAILABLE: "Approval lapsed: the expert is not taking bookings",
};

export interface LapseApprovedRequestArgs {
  kind: "consultation" | "mentorship";
  id: string;
  reason: LapseReason;
  actorUserId: string | null;
  /** A sweep's cohort age, repeated inside the CAS WHERE (#1775). */
  olderThan?: Date;
  /** A sweep's lapse instant: the CAS also requires no order still live at it. */
  lapsedAt?: Date;
}

export type LapseOutcome =
  | { moved: 0; appointmentId: null; holdNotices?: undefined }
  | {
      moved: 1;
      appointmentId: string | null;
      holdNotices?: StagedBackupInterestNotices;
      /** The orders this lapse expired, for a caller that cancels them after commit. */
      gatewayCancels?: GatewayCancel[];
    };

// The unpaid arm of the approval decision (#1775 B-9), one copy for every
// writer: the CAS WHERE below carries it, never a read ahead of it.
// #1778 — the whole client: the release also stages backup-interest notices.
type LapseTx = Tx;

/** A PENDING order still payable at `at`; one with no deadline is live, as the pay page reads it. */
function livePendingOrderWhere(at: Date): Prisma.PaymentWhereInput {
  return {
    paymentStatus: PaymentStatus.PENDING,
    OR: [{ expiresAt: null }, { expiresAt: { gte: at } }],
  };
}

/** Never throws on a lost CAS: `{ moved: 0 }` and no further write. */
export async function lapseApprovedRequest(
  tx: LapseTx,
  args: LapseApprovedRequestArgs,
): Promise<LapseOutcome> {
  const meta = {
    actorUserId: args.actorUserId,
    reason: args.reason,
    to: LAPSED_TO[args.reason],
    // Narrower than either target's map: only the live, still-payable shape
    // moves, so a withdrawal can never reach a paid or already-terminal row.
    fromIn: [AppointmentStatus.APPROVED_PENDING_PAYMENT],
    data: { pendingPaymentUrl: null },
  };
  // #1775 — a sweep repeats its cohort read's age predicate inside the CAS
  // WHERE: an updatedAt touch (reminder, nudge, reschedule) between read and
  // write must match zero rows rather than expire a live pay-link.
  const age = args.olderThan ? { updatedAt: { lt: args.olderThan } } : {};
  // A link reissued after the sweep's read (a re-mint mid-flight included) is
  // a live order again, so the CAS matches zero rows instead of expiring it.
  const lapsed = args.lapsedAt
    ? {
        NOT: {
          appointment: {
            payments: { some: livePendingOrderWhere(args.lapsedAt) },
          },
        },
      }
    : {};
  try {
    if (args.kind === "consultation") {
      await transitionConsultationRequest(tx, {
        ...meta,
        where: { id: args.id, ...age, ...lapsed, ...UNPAID_CONSULTATION },
      });
    } else {
      await transitionMentorshipRequest(tx, {
        ...meta,
        where: { id: args.id, ...age, ...lapsed, ...UNPAID_MENTORSHIP },
      });
    }
  } catch (error) {
    if (error instanceof IllegalTransitionError)
      return { moved: 0, appointmentId: null };
    throw error;
  }

  const rel = args.kind === "consultation" ? "consultationId" : "mentorshipId";
  const appointment = await tx.appointment.findFirst({
    where: { [rel]: args.id, deletedAt: null },
    select: {
      id: true,
      rescheduleRequests: {
        where: { status: "PENDING_REVIEW" },
        select: { id: true },
      },
    },
  });
  if (!appointment) return { moved: 1, appointmentId: null };

  // #1778 — the held times free: tell anyone waiting on them (same tx).
  const holdNotices = await stageNoticesForAppointmentHolds(tx, appointment.id);
  await transitionOccurrenceCompletion(tx, {
    actorUserId: args.actorUserId,
    reason: args.reason,
    where: {
      appointmentId: appointment.id,
      isTentative: true,
      deletedAt: null,
    },
    to: OccurrenceCompletionStatus.CANCELLED,
    data: { deletedAt: new Date() },
    allowZero: true,
  });
  // Nobody is left to answer a move of a booking that is over.
  if (appointment.rescheduleRequests?.length) {
    await declineOpenReschedules(tx, appointment.id, {
      actorUserId: args.actorUserId,
      reason: args.reason,
    });
  }
  // Each still-PENDING order is claimed by CAS and gives back what its checkout
  // consumed. A Razorpay "cancel" only reads the order, so none is called; a late
  // capture on the EXPIRED row is refunded.
  const { gatewayCancels } = await expirePendingPaymentsInTx(tx, {
    appointmentId: appointment.id,
    reason: LAPSE_NOTE[args.reason],
  });
  const hasHoldNotices =
    (holdNotices?.bells?.length ?? 0) > 0 ||
    (holdNotices?.emails?.length ?? 0) > 0;
  return {
    moved: 1,
    appointmentId: appointment.id,
    ...(gatewayCancels.length > 0 ? { gatewayCancels } : {}),
    ...(hasHoldNotices && holdNotices ? { holdNotices } : {}),
  };
}

// ---------------------------------------------------------------------------
// the expert's Withdraw: the lapse core on ONE row, on command.
// ---------------------------------------------------------------------------

export const WITHDRAWN_BY_EXPERT_REASON =
  "The expert withdrew the approval before it was paid, so the held times were released. No payment was taken.";

/** What the routes read: ownership, the wrapper for the lock, the notice's names. */
const WITHDRAW_SELECT = {
  id: true,
  requestedBy: { select: { user: { select: { id: true, name: true } } } },
  appointment: {
    select: {
      id: true,
      organizationId: true,
      occurrences: {
        where: { deletedAt: null },
        orderBy: { startsAt: "asc" as const },
        take: 1,
        select: { startsAt: true },
      },
    },
  },
} as const;
const WITHDRAW_PLAN_SELECT = {
  select: {
    title: true,
    expertProfileId: true,
    organizationId: true,
    expertProfile: { select: { user: { select: { name: true } } } },
  },
} as const;

/** Who is asking: the routes build it from the session (auth stays theirs). */
export interface WithdrawActor {
  userId: string;
  expertProfileId: string | null | undefined;
  privileged: boolean;
}

/**
 * `withAppointmentLock`'s shape, injected: the Redis client behind it does not
 * load under jsdom, and the sweeps import this module. The callback is handed
 * the grant so a RETRY LOOP can re-grant it per attempt — see `renewLock`.
 */
export type AppointmentLock = <T>(
  appointmentId: string,
  fn: (lock: unknown) => Promise<T>,
) => Promise<T>;

/**
 * How a withdrawn approval's CAS is re-serialised between retries. Injected
 * beside the lock for the same reason the lock is: the Redis module must stay
 * out of this file so the sweeps that share `lapseApprovedRequest` load without
 * it. Production passes `renewAppointmentLock`; a test passes a spy.
 */
export type RenewInjectedLock = (lock: unknown) => Promise<void>;

/** The repo's typed-error convention (lock 423 / 503, IllegalTransition 409). */
function isTypedHttpError(
  error: unknown,
): error is Error & { httpStatus: number; code: string } {
  return (
    error instanceof Error &&
    typeof (error as { httpStatus?: unknown }).httpStatus === "number" &&
    typeof (error as { code?: unknown }).code === "string"
  );
}

/**
 * Serialises on the appointment atom, runs the lapse core in one Serializable
 * transaction, and tells the learner after the commit. Every refusal is a
 * typed `Refusal` the route hands to `apiError`: 404, 403, and 409
 * `REQUEST_CHANGED_ELSEWHERE` for a lost CAS (a capture that flipped the
 * request first through the single writer) — nothing was written then. Lock
 * outcomes keep their 423 / 503 codes. `next/server` and the Redis lock stay
 * out of this module so the sweeps that share the core still load under jsdom.
 *
 * Answers `{ status: "CANCELLED" }`: an expert with standing ended a live
 * booking, which is what the row now says too. It used to answer — and write —
 * `EXPIRED`, which is reserved for a window that ran out.
 */
/** The ownership read: the request and its plan, or a 404 / 403 refusal. */
async function readOwnedRequest(id: string, actor: WithdrawActor) {
  const row = await prisma.consultation.findUnique({
    where: { id },
    select: { ...WITHDRAW_SELECT, consultationPlan: WITHDRAW_PLAN_SELECT },
  });
  if (!row) throw requestGone();
  const plan = row.consultationPlan;
  // On an organisation's plan the named expert owns the request only while its active expert.
  const owns = await isNamedExpertOfPlan(prisma, plan, actor.expertProfileId);
  if (!owns && !actor.privileged) {
    if (!(await knowsRequest(prisma, actor.userId, "consultation", id)))
      throw requestGone();
    throw new Refusal({
      code: "FORBIDDEN",
      httpStatus: 403,
      userMessage: "Only the expert who approved this request can withdraw it.",
    });
  }
  return { row, plan };
}

/** Only a 1:1 awaits payment after approval; a plan is paid at checkout. */
export async function withdrawApproval(args: {
  id: string;
  actor: WithdrawActor;
  lock: AppointmentLock;
  /**
   * Re-grants `lock` at the top of every retry attempt. Required beside the lock
   * rather than defaulted, so the Redis renewal cannot be forgotten here: the
   * retry loop outlives the grant (see `run`).
   */
  renewLock: RenewInjectedLock;
}): Promise<{ status: "CANCELLED" }> {
  const { row, plan } = await readOwnedRequest(args.id, args.actor);

  const run = (lock: unknown) =>
    withSerializableRetry(async () => {
      // 4 attempts × (10 s maxWait + 30 s timeout) ≈ 160 s outlive the fixed
      // 75 s grant, so each attempt re-grants it — the same shape the approval
      // route uses through `renewApprovalLock` (#1319). Not renewing here only
      // ever cost serialisation: the request CAS below carries the money
      // predicate in its WHERE, so a second withdraw running concurrently
      // matches zero rows and answers REQUEST_CHANGED_ELSEWHERE.
      await args.renewLock(lock);
      return prisma.$transaction(
        (tx) =>
          lapseApprovedRequest(tx, {
            kind: "consultation",
            id: args.id,
            reason: "WITHDRAWN_BY_EXPERT",
            actorUserId: args.actor.userId,
          }),
        {
          ...SLOT_TRANSITION_TX_OPTIONS,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        },
      );
    });
  // A request with no wrapper has no atom to contend for; the one CAS still runs.
  let moved: 0 | 1;
  let holdNotices: StagedBackupInterestNotices | undefined;
  try {
    ({ moved, holdNotices } = row.appointment
      ? await args.lock(row.appointment.id, run)
      : await run(null));
  } catch (error) {
    if (isTypedHttpError(error)) {
      throw new Refusal({
        code: error.code,
        httpStatus: error.httpStatus,
        userMessage: error.message,
      });
    }
    throw error;
  }
  if (moved === 0)
    throw new Refusal({
      code: "REQUEST_CHANGED_ELSEWHERE",
      userMessage: "This request changed elsewhere — it may already be paid.",
      devMessage: `consultation ${args.id} was not APPROVED_PENDING_PAYMENT at write time`,
    });
  await flushBackupInterestNotices(holdNotices);

  // After the commit, like the sweeps: the bell and email ride their outboxes,
  // so a replay of this route cannot ring twice.
  const learner = row.requestedBy?.user;
  if (row.appointment && learner) {
    await notifyLearnerRequestExpired({
      appointmentId: row.appointment.id,
      organizationId: row.appointment.organizationId,
      learnerUserId: learner.id,
      learnerName: learner.name ?? "Learner",
      expertName: plan?.expertProfile?.user?.name ?? "Expert",
      planTitle: plan?.title ?? "Consultation",
      appointmentType: "CONSULTATION",
      startsAt: row.appointment.occurrences[0]?.startsAt ?? null,
      reason: WITHDRAWN_BY_EXPERT_REASON,
    });
  }
  return { status: "CANCELLED" };
}

export const TOO_CLOSE_TO_PAY_REASON =
  "The session starts too soon to pay for it first, so the approval was released. No payment was taken.";

/**
 * The mint's safety net: an approval whose pay window can no longer open is
 * lapsed (EXPIRED, holds released, open order expired) and the learner told
 * once, instead of sitting awaiting a payment nobody can make.
 */
export async function lapseTooCloseApproval(args: {
  kind: "consultation" | "mentorship";
  id: string;
  learnerUserId: string;
  learnerName: string | null;
  expertName: string | null;
  planTitle: string;
  organizationId: string | null;
  startsAt: Date | null;
}): Promise<boolean> {
  const outcome = await withSerializableRetry(() =>
    prisma.$transaction(
      (tx) =>
        lapseApprovedRequest(tx, {
          kind: args.kind,
          id: args.id,
          reason: "TOO_CLOSE_TO_PAY",
          actorUserId: null,
        }),
      {
        ...SLOT_TRANSITION_TX_OPTIONS,
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      },
    ),
  );
  if (outcome.moved === 0) return false;
  await flushBackupInterestNotices(outcome.holdNotices);
  if (outcome.appointmentId) {
    await notifyLearnerRequestExpired({
      appointmentId: outcome.appointmentId,
      organizationId: args.organizationId,
      learnerUserId: args.learnerUserId,
      learnerName: args.learnerName ?? "Learner",
      expertName: args.expertName ?? "Expert",
      planTitle: args.planTitle,
      appointmentType:
        args.kind === "consultation" ? "CONSULTATION" : "MENTORSHIP",
      startsAt: args.startsAt,
      reason: TOO_CLOSE_TO_PAY_REASON,
    });
  }
  return true;
}
