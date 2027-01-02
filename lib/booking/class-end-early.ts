/**
 * The host ends a class before its last session: the sessions ahead and the free extras go, every seat gets back what it
 * was not given, and the class reads Completed, so its seats, recordings and reviews stay as after a full course.
 *
 * Money is the whole-class cancel's own sizing under the class-end key. Lock order: event checkout → appointment.
 */
import { unpaidChargeLine } from "@/lib/appointments/payment-display";
import { notifyAppointmentCompleted } from "@/lib/novu/service";
import { stageAppointmentCompletedEmails } from "@/lib/email/senders/booking";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import { collaboratorUserIds } from "@/lib/collaborators/recipients";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import type { StagedTrigger } from "@/lib/novu/outbox";
import { appointmentItemHref } from "@/lib/novu/resolve-href";
import { flushNotificationsAfter } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import { refundNoticeText } from "@/lib/notifications/refund-wording";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import {
  classSeriesLedgers,
  quoteWholeEventRefunds,
  refundWholeEventPayments,
  stampClassEndedEarlyRefundsOwed,
  type EventSeatPlan,
  seatCashPaise,
  type WholeEventRefundSummary,
} from "@/lib/payments/operations/event-refunds";
import { classEndedEarlyRefundReason } from "@/lib/payments/operations/refund-cause";
import { restoreEarningsHold } from "@/lib/payments/payouts/earnings-hold";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";
import { requestLockTiers } from "@/utils/appointmentlock";
import { formatCurrencyAmount } from "@/utils/formatting";
import { BookingRuleError } from "./booking-rule-error";
import { readCancelWindowState } from "./cancellation-scope";
import {
  CLASS_ENDED_EARLY_REASON,
  endEarlyState,
} from "./class-end-early-rules";
import type { HostedClass } from "./class-sessions";
import { soldClassSize, soldSeatsRead, soldSessionNumbers } from "./class-sold";
import { recordExpertStrike } from "./expert-reliability";
import { SOLD_LEARNER_SEAT, hasExtrasAhead } from "./extra-session-seats";
import { AWAITING_HUMAN } from "./misses";
import { transitionParticipantSeats } from "./participants";
import { lockBookingPayments } from "./plan-advances";
import { RETIME_TX_OPTIONS } from "./retime-leave";
import { cancelWindowRefusal } from "./session-window";
import { IllegalTransitionError } from "@/lib/enterprise/transitions";
import {
  cancelExtrasAhead,
  SLOT_RESCHEDULABLE_FROM,
  transitionClassEvent,
  transitionOccurrenceCompletion,
} from "./transitions";

const notAllowed = (message: string) =>
  new BookingRuleError("CLASS_END_NOT_ALLOWED", message);

/** Reads whether the class may end now, on the caller's client. */
async function readEndEarly(db: PrismaLike, hosted: HostedClass, now: Date) {
  const appointmentId = hosted.appointment.id;
  const cls = await db.class.findUniqueOrThrow({
    relationLoadStrategy: "join",
    where: { id: hosted.cls.id },
    select: {
      status: true,
      classPlan: { select: { totalSessions: true } },
      appointment: { select: { participants: soldSeatsRead() } },
    },
  });
  const sessions = await db.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null },
    select: {
      id: true,
      ordinal: true,
      startsAt: true,
      endsAt: true,
      isTentative: true,
      completionStatus: true,
      hostCancelledAt: true,
      voidedAt: true,
      outcome: true,
      outcomeAt: true,
      outcomeConfirmedAt: true,
      seatsSettledAt: true,
    },
  });
  const parked = await db.appointmentOccurrence.count({
    where: { appointmentId, ...AWAITING_HUMAN },
  });
  const windowState = await readCancelWindowState(
    db,
    { appointmentId, classId: null },
    now,
  );
  const seats = cls.appointment?.participants ?? [];
  const state = endEarlyState(
    sessions,
    {
      numbers: soldSessionNumbers(seats),
      size: soldClassSize(seats, cls.classPlan.totalSessions),
    },
    now,
    parked > 0,
  );
  const running =
    windowState === "IN_PROGRESS"
      ? cancelWindowRefusal(windowState, { appointmentId }, "host")
      : null;
  return {
    ...state,
    status: cls.status,
    refusal:
      cls.status === "SCHEDULED"
        ? (running?.userMessage ?? state.refusal)
        : "Only a class that is running can be ended.",
  };
}

export interface EndEarlyPreview {
  held: number;
  sold: number;
  /** Why it can't be ended now; the figures are null then. */
  refusal: string | null;
  refundPaise: number | null;
  /** Seats that get money back, and seats whose refund a person decides. */
  seats: number;
  supportSeats: number;
  hasExtras: boolean;
}

/** What ending the class now would do, from the plan the door itself stamps; writes nothing. */
export async function previewClassEndEarly(
  hosted: HostedClass,
): Promise<EndEarlyPreview> {
  const { held, sold, refusal } = await readEndEarly(
    prisma,
    hosted,
    new Date(),
  );
  if (refusal) {
    return {
      held,
      sold,
      refusal,
      refundPaise: null,
      seats: 0,
      supportSeats: 0,
      hasExtras: false,
    };
  }
  const quote = await quoteWholeEventRefunds(
    "class",
    hosted.cls.id,
    await classSeriesLedgers(hosted.cls.id),
    "class-end",
  );
  return {
    held,
    sold,
    refusal: null,
    refundPaise: quote.owedPaise,
    seats: quote.seats,
    supportSeats: quote.parkedSeats,
    hasExtras: await hasExtrasAhead(prisma, hosted.appointment.id),
  };
}

export interface EndedClass {
  held: number;
  sold: number;
  refund: WholeEventRefundSummary | null;
}

/** Ends the class, or refuses with nothing written; a repeat after it ended answers the same and moves no money. */
export async function endClassEarly(args: {
  hosted: HostedClass;
  actorUserId: string;
  /** The plan's own expert ends it, not an operator of their organisation: only then is there a strike. */
  byExpert: boolean;
  /** The refund the host was shown; another figure refuses. */
  expectedRefundPaise: number;
}): Promise<EndedClass> {
  const { hosted, actorUserId } = args;
  const appointmentId = hosted.appointment.id;
  const classId = hosted.cls.id;
  const { withEventCheckoutLock, withAppointmentLock } = requestLockTiers();
  const ended = await withEventCheckoutLock(
    { appointmentType: "CLASS", eventId: classId },
    () =>
      withAppointmentLock(appointmentId, () =>
        prisma.$transaction((tx) => endInTx(tx, args), RETIME_TX_OPTIONS),
      ),
  );
  if (!ended.plans) return { ...ended.count, refund: null };
  const refund = await refundWholeEventPayments(
    "class",
    classId,
    classEndedEarlyRefundReason(ended.count),
    actorUserId,
    { plans: ended.plans },
  );
  await flushNotificationsAfter(
    {
      bells: ended.bells,
      emails: [{ rows: ended.rows, emailType: "CLASS_SESSION_COMPLETED" }],
    },
    "class-ended-early",
  );
  return { ...ended.count, refund };
}

async function endInTx(
  tx: Tx,
  {
    hosted,
    actorUserId,
    byExpert,
    expectedRefundPaise,
  }: Parameters<typeof endClassEarly>[0],
) {
  const appointmentId = hosted.appointment.id;
  const classId = hosted.cls.id;
  const { organizationId } = hosted.appointment;
  // Before the end's instant, so a session refund that fails is judged in the order it met this lock.
  await lockBookingPayments(tx, appointmentId);
  const now = new Date();
  const state = await readEndEarly(tx, hosted, now);
  const count = { held: state.held, sold: state.sold };
  if (state.status === "COMPLETED" && (await endedEarlyBefore(tx, classId))) {
    return { count, plans: null, bells: [], rows: [] };
  }
  if (state.refusal) throw notAllowed(state.refusal);
  const audit = {
    actorUserId,
    organizationId,
    reason: CLASS_ENDED_EARLY_REASON,
    at: now,
  };
  try {
    await transitionClassEvent(tx, {
      ...audit,
      appointmentId,
      where: { id: classId },
      whereAnd: { appointment: { occurrences: { none: AWAITING_HUMAN } } },
      to: "COMPLETED",
    });
  } catch (error) {
    if (!(error instanceof IllegalTransitionError)) throw error;
    throw notAllowed("This class changed meanwhile. Refresh and try again.");
  }

  const plans = await stampClassEndedEarlyRefundsOwed(tx, {
    classId,
    reason: classEndedEarlyRefundReason(count),
    endedAt: now,
    // Thrown before anything is stamped, so the whole end rolls back.
    assertPlanned: (plannedPaise) => {
      if (plannedPaise === expectedRefundPaise) return;
      throw new BookingRuleError(
        "CLASS_END_QUOTE_CHANGED",
        `What goes back is now ${formatCurrencyAmount(plannedPaise, "INR")}. Check the new amount and confirm again.`,
      );
    },
  });

  const learners = (
    await tx.appointmentParticipant.findMany({
      where: { appointmentId, ...SOLD_LEARNER_SEAT },
      select: { userId: true },
    })
  ).map((seat) => seat.userId);
  if (byExpert && learners.length > 0 && hosted.cls.classPlan.expertProfileId) {
    await recordExpertStrike(tx, {
      expertProfileId: hosted.cls.classPlan.expertProfileId,
      cause: "EXPERT_CANCEL",
      appointmentId,
      occurrenceIds: state.aheadIds,
      organizationId,
    });
  }
  // No `hostCancelledAt`: these are not misses, so no strike, make-up or later refund starts from one.
  await transitionOccurrenceCompletion(tx, {
    ...audit,
    appointmentId,
    where: { id: { in: state.aheadIds }, appointmentId },
    to: "CANCELLED",
    fromIn: SLOT_RESCHEDULABLE_FROM,
    data: { deletedAt: now },
    allowZero: true,
  });
  // The refund above pays these too, so the 14-day job finds them settled.
  await tx.appointmentOccurrence.updateMany({
    where: { id: { in: state.missedIds }, seatsSettledAt: null },
    data: { seatsSettledAt: now },
  });
  const hadExtras = await hasExtrasAhead(tx, appointmentId, now);
  await cancelExtrasAhead(tx, appointmentId, audit);
  // A checkout still holding a place can't buy a class that is over; a payment that lands later is refunded.
  await transitionParticipantSeats(
    tx,
    { appointmentId, role: "LEARNER", status: "HELD" },
    "CANCELLED",
    { reason: "event_cancelled", actorUserId, at: now },
  );
  // The hold was dated from the last planned session; the taught ones set it now.
  await restoreEarningsHold(tx, appointmentId);

  const notices = await stageEndNotices(tx, {
    hosted,
    actorUserId,
    learners,
    plans,
    count,
    hadExtras,
  });
  return { count, plans, ...notices };
}

const endedEarlyBefore = async (tx: Tx, classId: string) =>
  (await tx.bookingStatusHistory.findFirst({
    where: {
      entity: "CLASS",
      entityId: classId,
      reason: CLASS_ENDED_EARLY_REASON,
    },
    select: { id: true },
  })) !== null;

/** What one seat's plan sends back, in the learner's words; empty for a seat that paid nothing. */
export function seatRefundWords(
  plan: EventSeatPlan | undefined,
  paymentIntent: string,
): string {
  if (plan?.kind === "owe" && plan.member?.cancelledPaise) {
    return unpaidChargeLine(plan.member);
  }
  if (plan?.kind === "owe") {
    return refundNoticeText(
      seatCashPaise(plan),
      "INR",
      true,
      !plan.member ? fundingRailForIntent(paymentIntent) : "GATEWAY",
    );
  }
  return plan?.kind === "parked" || plan?.kind === "escalate"
    ? "Our team will work out what comes back to you for the sessions that didn't run."
    : "";
}

async function stageEndNotices(
  tx: Tx,
  args: {
    hosted: HostedClass;
    actorUserId: string;
    learners: string[];
    plans: ReadonlyMap<string, EventSeatPlan>;
    count: { held: number; sold: number };
    hadExtras: boolean;
  },
) {
  const { hosted, actorUserId, learners, plans, count, hadExtras } = args;
  const { classPlan } = hosted.cls;
  const appointmentId = hosted.appointment.id;
  const payments = await tx.payment.findMany({
    where: { id: { in: [...plans.keys()] } },
    select: { id: true, userId: true, paymentIntent: true },
  });
  const ran = `${count.held} of ${count.sold} sessions ran.${hadExtras ? " Its extra sessions are cancelled too." : ""}`;
  // Learners owed the same amount share one notice.
  const groups = new Map<string, string[]>();
  for (const userId of learners) {
    if (userId === actorUserId) continue;
    const refund = payments
      .filter((payment) => payment.userId === userId)
      .map((p) => seatRefundWords(plans.get(p.id), p.paymentIntent))
      .find((words) => words !== "");
    const text = refund ? `${ran} ${refund}` : ran;
    groups.set(text, [...(groups.get(text) ?? []), userId]);
  }
  const hostSide = [
    classPlan.expertProfile?.user.id,
    ...(await collaboratorUserIds("class", classPlan.id, tx)),
  ].filter(
    (id): id is string => !!id && id !== actorUserId && !learners.includes(id),
  );
  const planTitle = planTitleOrSessionLabel(classPlan.title, "class");
  const dashboardUrl = appointmentItemHref(appointmentId);
  const bell = {
    ...notificationScope(hosted.appointment.organizationId),
    appointmentId,
    appointmentType: "class",
    expertName: classPlan.expertProfile?.user.name ?? "Your host",
    learnerName: "Participant",
    planTitle,
    dashboardUrl,
  };
  const opts = {
    tx,
    deferAttempt: true,
    dedupeKey: `class-ended-early:${hosted.cls.id}`,
  };
  const bells: Array<StagedTrigger | undefined> = [];
  const rows: StagedRecipientEmail[] = [];
  for (const [endedEarlyText, userIds] of groups) {
    const staged = await notifyAppointmentCompleted(
      userIds,
      { ...bell, endedEarlyText },
      {
        ...opts,
        required: { kind: "CANCELLED_BY_HOST", recipients: userIds },
      },
    );
    bells.push(...staged.map((r) => r.staged));
    rows.push(
      ...(await stageAppointmentCompletedEmails(tx, {
        appointmentId,
        userIds,
        attendeeUserIds: userIds,
        planTitle,
        appointmentType: "class",
        endedEarlyText,
        dashboardUrl,
      })),
    );
  }
  if (hostSide.length > 0) {
    const staged = await notifyAppointmentCompleted(
      [...new Set(hostSide)],
      { ...bell, endedEarlyText: ran },
      opts,
    );
    bells.push(...staged.map((r) => r.staged));
  }
  return { bells, rows };
}
