/**
 * The bells and emails of a cancelled booking or event, staged in the transaction that cancels it, so a cancel never
 * stands untold. The refund is only owed then, so each line says where the money goes, never that it has gone.
 */
import { unpaidChargeLine } from "@/lib/appointments/payment-display";
import { liveParticipant } from "@/lib/booking/participants";
import { LIVE_SUCCEEDED_PAYMENT_WHERE } from "@/lib/booking/cancellation-scope";
import {
  prepareAppointmentCancelledEmail,
  stageAppointmentCancelledEmailOrAbort,
  type AppointmentCancelledEmailArgs,
} from "@/lib/email/senders/booking";
import type { StagedRecipientEmail } from "@/lib/email/send-to-recipients";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import {
  owedRefundAmountText,
  owedRefundText,
} from "@/lib/notifications/refund-wording";
import type { RequiredNoticeKind } from "@/lib/notifications/required-notices";
import { notifyAppointmentCancelled } from "@/lib/novu";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import {
  appointmentItemHref,
  bookingNoticeLink,
  notificationHref,
} from "@/lib/novu/resolve-href";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import { notificationScope } from "@/lib/novu/workflows";
import {
  memberPartOfPrice,
  readPaidByMember,
  unpaidChargeAfter,
  type PaidByMember,
} from "@/lib/payments/billing/paid-by-member";
import { REFUND_WAITS_FOR_DISPUTE_TEXT } from "@/lib/payments/dispute-guard";
import { BOOKING_FROZEN_DISPUTE_WHERE } from "@/lib/payments/dispute-status";
import {
  fundingRailForIntent,
  isPriceFreePayment,
} from "@/lib/payments/funding-rail";
import {
  classSeriesLedgers,
  type EventSeatPlan,
  previewEventSeats,
} from "@/lib/payments/operations/event-refunds";
import { outageRefundNote } from "@/lib/payments/operations/refund-cause";
import type { RefundOwedMarker } from "@/lib/payments/operations/refund-owed";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
import prisma, { type PrismaLike, type Tx } from "@/lib/prisma";

export type NoticeCanceller = "expert" | "learner" | "system";

type SeatMoney = {
  paymentId: string;
  userId: string;
  /** Every payment that holds the payer's money for the seat ({@link paidWithOf}). */
  paidWith: string[];
};

/** An event's live seats by where their money goes back to. */
export interface AttendeesByRail {
  all: string[];
  gateway: SeatMoney[];
  credits: SeatMoney[];
  internal: SeatMoney[];
  /** Members who had not paid their own price yet. */
  unpaid: SeatMoney[];
  free: string[];
}

/** Where a paid seat's money goes back to; a member who has not paid their own price gets none. */
function railOf(
  paymentIntent: string,
  byMember: PaidByMember | undefined,
): "gateway" | "credits" | "internal" | "unpaid" {
  if (byMember) {
    return byMember.charges.some((charge) => charge.paid)
      ? "gateway"
      : "unpaid";
  }
  const rail = fundingRailForIntent(paymentIntent);
  if (rail === "CREDITS") return "credits";
  return rail === "INTERNAL" ? "internal" : "gateway";
}

/** The booking's own payment, and what a member paid beside it out of their own pocket. */
export const paidWithOf = (
  paymentId: string,
  byMember: PaidByMember | null | undefined,
): string[] => [
  paymentId,
  ...(byMember?.charges ?? []).flatMap((charge) =>
    charge.paid ? [charge.paid.paymentId] : [],
  ),
];

/** Read off the seats as well as the payments, so a free seat is told too. */
export async function eventAttendeesByRail(
  appointmentId: string,
): Promise<AttendeesByRail> {
  const [payments, seats] = await Promise.all([
    prisma.payment.findMany({
      where: { appointmentId, ...LIVE_SUCCEEDED_PAYMENT_WHERE },
      select: {
        id: true,
        userId: true,
        paymentIntent: true,
        amountPaise: true,
        originalAmountPaise: true,
      },
    }),
    prisma.appointmentParticipant.findMany({
      where: { appointmentId, role: "LEARNER", ...liveParticipant() },
      select: { userId: true },
    }),
  ]);
  const seated = new Set(seats.map((s) => s.userId));
  const out: AttendeesByRail = {
    all: [...seated],
    gateway: [],
    credits: [],
    internal: [],
    unpaid: [],
    free: [],
  };
  const paid = new Set<string>();
  const paidByMember = await readPaidByMember(prisma, payments);
  for (const p of payments) {
    // A seat given back earlier was already told (and refunded) when it left.
    if (!seated.has(p.userId)) continue;
    if (
      isPriceFreePayment({
        paymentIntent: p.paymentIntent,
        amountPaise: Number(p.amountPaise),
        listPricePaise: Number(p.originalAmountPaise),
      })
    )
      continue;
    paid.add(p.userId);
    const byMember = paidByMember.get(p.id);
    out[railOf(p.paymentIntent, byMember)].push({
      paymentId: p.id,
      userId: p.userId,
      paidWith: paidWithOf(p.id, byMember),
    });
  }
  out.free = out.all.filter((id) => !paid.has(id));
  return out;
}

/** Seats whose member had not paid yet, by what each reads of the charge that ends. */
function unpaidByLine(
  seats: SeatMoney[],
  plans: ReadonlyMap<string, EventSeatPlan>,
): Map<string, SeatMoney[]> {
  const byLine = new Map<string, SeatMoney[]>();
  for (const seat of seats) {
    const plan = plans.get(seat.paymentId);
    const member = plan?.kind === "owe" ? plan.member : undefined;
    const line = member ? unpaidChargeLine(member) : "";
    byLine.set(line, [...(byLine.get(line) ?? []), seat]);
  }
  return byLine;
}

interface AttendeeGroup {
  name: string;
  userIds: string[];
  refundText?: string;
}

/**
 * One email per thing to say about the money; a class series refunds only the sessions not yet held. `plans` is what
 * the cancel owes each seat, and empty before it is known, when every paid seat is taken as owed.
 */
function attendeeGroups(
  a: AttendeesByRail,
  isClass: boolean,
  plans: ReadonlyMap<string, EventSeatPlan>,
  disputed: ReadonlySet<string>,
): AttendeeGroup[] {
  const kindOf = (seat: SeatMoney) => plans.get(seat.paymentId)?.kind ?? "owe";
  const owed = (seats: SeatMoney[]) =>
    seats.filter((s) => kindOf(s) === "owe" && !disputed.has(s.paymentId));
  const ids = (seats: SeatMoney[]) => [...new Set(seats.map((s) => s.userId))];
  const paid = [...a.gateway, ...a.credits, ...a.internal, ...a.unpaid];
  const refund = isClass
    ? "Your refund for the sessions not yet held"
    : "Your full refund for this event";
  return [
    {
      name: "gateway",
      userIds: ids(owed(a.gateway)),
      refundText: owedRefundText("GATEWAY", refund),
    },
    {
      name: "credits",
      userIds: ids(owed(a.credits)),
      refundText: owedRefundText("CREDITS", refund),
    },
    {
      name: "internal",
      userIds: ids(owed(a.internal)),
      refundText: owedRefundText("INTERNAL", refund),
    },
    ...[...unpaidByLine(owed(a.unpaid), plans)].map(([line, seats]) => ({
      name: `unpaid:${line}`,
      userIds: ids(seats),
      refundText: line || undefined,
    })),
    {
      name: "disputed",
      userIds: ids(
        paid.filter((s) => kindOf(s) === "owe" && disputed.has(s.paymentId)),
      ),
      refundText: REFUND_WAITS_FOR_DISPUTE_TEXT,
    },
    {
      // A person sizes these, so no amount and no time is promised.
      name: "by-hand",
      userIds: ids(
        paid.filter((s) => ["escalate", "parked"].includes(kindOf(s))),
      ),
      refundText: "Your refund is being processed.",
    },
    {
      name: "nothing-due",
      userIds: [
        ...new Set([
          ...a.free,
          ...ids(paid.filter((s) => kindOf(s) === "settled")),
        ]),
      ],
    },
  ].filter((group) => group.userIds.length > 0);
}

/** What the cancel knows before its transaction. */
export interface CancelNoticeFacts {
  appointmentId: string;
  organizationId: string | null;
  appointmentType: string;
  planTitle?: string;
  expertUserId?: string;
  learnerUserId?: string;
  expertName?: string;
  learnerName?: string;
  /** The plan's accepted collaborators. */
  collaboratorIds: string[];
  attendees: AttendeesByRail | null;
  startsAt: Date | null;
  /** A whole mentorship or class: the sessions that go with it. */
  plan?: { kind: "class" | "mentorship"; sessions: Date[] };
  actorUserId: string;
  canceller: NoticeCanceller;
  /** Who the cancel was for, when neither the expert nor the learner. */
  by: "staff" | "organisation" | "host" | "learner";
  /** The paying organisation that cancelled, by name. */
  organizationName?: string;
  reason?: string;
}

/** What the transaction decided about the money. */
export interface CancelNoticeMoney {
  /** A 1:1's line, or nothing to say. */
  refundText?: string;
  eventPlans: ReadonlyMap<string, EventSeatPlan> | null;
}

/** A 1:1 cancel's money line from the refund its transaction owes. */
export function cancelMoneyText(
  owed: RefundOwedMarker | null,
  payment: { paymentIntent: string; paidByMember: PaidByMember | null } | null,
  refundPaise: number,
): string | undefined {
  if (!owed || !payment) return undefined;
  const amountPaise = owed.amountPaise ?? refundPaise;
  const by = payment.paidByMember;
  if (by) {
    const back = memberPartOfPrice(by, amountPaise).refundPaise;
    return back > 0
      ? owedRefundAmountText("GATEWAY", back, SETTLEMENT_CURRENCY)
      : unpaidChargeLine(unpaidChargeAfter(by, amountPaise)) || undefined;
  }
  const line = owedRefundAmountText(
    fundingRailForIntent(payment.paymentIntent),
    amountPaise,
    SETTLEMENT_CURRENCY,
  );
  const outage = outageRefundNote(owed.reason, amountPaise);
  return outage ? `${line} ${outage}` : line;
}

const REQUIRED_KIND: Record<
  CancelNoticeFacts["by"],
  RequiredNoticeKind | null
> = {
  staff: "CANCELLED_BY_STAFF",
  organisation: "CANCELLED_BY_ORGANISATION",
  host: "CANCELLED_BY_HOST",
  learner: null,
};

/** Who hears it whatever their switches say: the booked people, and every party when our staff cancelled. */
function toldAlways(facts: CancelNoticeFacts, everyone: string[]): string[] {
  if (facts.by === "learner") return [];
  const told =
    facts.by === "staff"
      ? everyone
      : [facts.learnerUserId, ...(facts.attendees?.all ?? [])];
  return told.filter((id): id is string => !!id && id !== facts.actorUserId);
}

/** The canceller's name in the email; an organisation is named, the platform reads "Familiarise". */
function cancellerName(facts: CancelNoticeFacts): string {
  if (facts.canceller === "expert") return facts.expertName || "The expert";
  if (facts.canceller === "learner") return facts.learnerName || "The learner";
  return facts.organizationName || "Familiarise";
}

function namesOf(facts: CancelNoticeFacts) {
  const attendeeIds = facts.attendees?.all ?? [];
  const everyone = [
    ...new Set(
      [
        facts.expertUserId,
        facts.learnerUserId,
        ...attendeeIds,
        ...facts.collaboratorIds,
      ].filter((id): id is string => !!id),
    ),
  ];
  const attending = new Set(attendeeIds);
  return {
    everyone,
    attending: everyone.filter((id) => attending.has(id)),
    others: everyone.filter((id) => !attending.has(id)),
    planTitle: planTitleOrSessionLabel(facts.planTitle, facts.appointmentType),
    listUrl: notificationHref(facts.organizationId, "appointments"),
  };
}

function emailArgs(
  facts: CancelNoticeFacts,
  to: {
    userIds: string[];
    attendeeUserIds: (string | undefined)[];
    refundText?: string;
    refundUserIds: string[];
    dashboardUrl: string;
  },
): AppointmentCancelledEmailArgs {
  return {
    appointmentId: facts.appointmentId,
    startsAt: facts.startsAt,
    ...(facts.plan && {
      plan: { ...facts.plan, title: namesOf(facts).planTitle },
    }),
    cancelledBy: cancellerName(facts),
    reason: facts.reason,
    onCalendar: true,
    ...to,
  };
}

const attendeeEmailArgs = (facts: CancelNoticeFacts, group: AttendeeGroup) =>
  emailArgs(facts, {
    userIds: group.userIds,
    attendeeUserIds: group.userIds,
    refundText: group.refundText,
    refundUserIds: group.refundText ? group.userIds : [],
    dashboardUrl: namesOf(facts).listUrl,
  });

/** Everybody who hears of the cancel without a seat in it: the expert, the co-hosts and a 1:1's learner. */
const otherEmailArgs = (facts: CancelNoticeFacts, refundText?: string) =>
  emailArgs(facts, {
    userIds: namesOf(facts).others,
    attendeeUserIds: [facts.learnerUserId],
    refundText,
    refundUserIds: facts.learnerUserId ? [facts.learnerUserId] : [],
    dashboardUrl: appointmentItemHref(facts.appointmentId),
  });
const OTHERS = "others";

export type PreparedEventEmails = ReadonlyMap<string, PreparedSpecEmails>;

/**
 * Renders a cancelled event's emails before its transaction, from the plan that transaction is about to make; only one
 * that then reads differently, or was not ready, is rendered in it.
 */
export async function prepareEventEmails(
  facts: CancelNoticeFacts,
  event: { kind: "class" | "webinar"; id: string } | null,
  cancelledAt: Date,
): Promise<PreparedEventEmails> {
  const ready = new Map<string, PreparedSpecEmails>();
  if (!event || !facts.attendees) return ready;
  try {
    await renderEventEmails(ready, facts, facts.attendees, event, cancelledAt);
  } catch (error) {
    console.warn("[cancel] the rest renders in the transaction:", error);
  }
  return ready;
}

async function renderEventEmails(
  ready: Map<string, PreparedSpecEmails>,
  facts: CancelNoticeFacts,
  attendees: AttendeesByRail,
  event: { kind: "class" | "webinar"; id: string },
  releasedAt: Date,
): Promise<void> {
  const ledgers =
    event.kind === "class"
      ? await classSeriesLedgers(event.id, prisma, releasedAt)
      : null;
  const { plans } = await previewEventSeats(event.kind, event.id, ledgers, {
    releasedAt,
  });
  const groups = attendeeGroups(
    attendees,
    event.kind === "class",
    plans,
    await disputedPayments(prisma, attendees),
  );
  const emails = [
    ...groups.map(
      (group) => [group.name, attendeeEmailArgs(facts, group)] as const,
    ),
    [OTHERS, otherEmailArgs(facts)] as const,
  ];
  for (const [name, args] of emails) {
    if (args.userIds.length === 0) continue;
    ready.set(name, await prepareAppointmentCancelledEmail(args));
  }
}

/** The seats whose refund a dispute stops: one still open, or a lost one with no word yet of what the bank took. */
async function disputedPayments(
  db: Pick<PrismaLike, "dispute">,
  attendees: AttendeesByRail,
): Promise<Set<string>> {
  const seats = [
    ...attendees.gateway,
    ...attendees.credits,
    ...attendees.internal,
    ...attendees.unpaid,
  ];
  if (seats.length === 0) return new Set();
  const rows = await db.dispute.findMany({
    where: {
      paymentId: { in: seats.flatMap((seat) => seat.paidWith) },
      ...BOOKING_FROZEN_DISPUTE_WHERE,
    },
    select: { paymentId: true },
  });
  const stopped = new Set(rows.map((row) => row.paymentId));
  return new Set(
    seats
      .filter((seat) => seat.paidWith.some((id) => stopped.has(id)))
      .map((seat) => seat.paymentId),
  );
}

/** Stages every notice of the cancel in `tx`; a required one that can't be written or rendered rolls the cancel back. */
export async function stageCancelNotices(
  tx: Tx,
  facts: CancelNoticeFacts,
  money: CancelNoticeMoney,
  prepared: PreparedEventEmails,
): Promise<StagedNotificationBundle> {
  const { appointmentId, attendees } = facts;
  const names = namesOf(facts);
  const kind = REQUIRED_KIND[facts.by];
  const recipients = toldAlways(facts, names.everyone);
  const required =
    kind && recipients.length > 0 ? { required: { kind, recipients } } : {};
  const bellPayload = {
    ...notificationScope(facts.organizationId),
    appointmentType: facts.appointmentType,
    expertName: facts.expertName || "Expert",
    learnerName: facts.learnerName || "Learner",
    planTitle: names.planTitle,
    dateTime: facts.startsAt?.toISOString(),
    reason: facts.reason,
    cancelledBy: facts.canceller,
    ...(facts.organizationName
      ? { organizationName: facts.organizationName }
      : {}),
  };
  // An event's attendees lost the booking with their seats, so their link is the list.
  const bells = [];
  for (const [to, openable] of [
    [names.others, appointmentId],
    [names.attending, null],
  ] as const) {
    if (to.length === 0) continue;
    const sent = await notifyAppointmentCancelled(
      to,
      { ...bellPayload, ...bookingNoticeLink(openable, names.listUrl) },
      { ...required, tx, entityRef: `appointment:${appointmentId}` },
    );
    bells.push(...(sent ?? []).map((result) => result?.staged));
  }

  const rows: StagedRecipientEmail[] = [];
  const groups = attendees
    ? attendeeGroups(
        attendees,
        facts.plan?.kind === "class",
        money.eventPlans ?? new Map(),
        await disputedPayments(tx, attendees),
      )
    : [];
  for (const group of groups) {
    rows.push(
      ...(await stageAppointmentCancelledEmailOrAbort(
        tx,
        attendeeEmailArgs(facts, group),
        prepared.get(group.name),
      )),
    );
  }
  if (names.others.length > 0) {
    rows.push(
      ...(await stageAppointmentCancelledEmailOrAbort(
        tx,
        otherEmailArgs(facts, money.refundText),
        prepared.get(OTHERS),
      )),
    );
  }
  return { bells, emails: [{ rows, emailType: "APPOINTMENT_CANCELLED" }] };
}
