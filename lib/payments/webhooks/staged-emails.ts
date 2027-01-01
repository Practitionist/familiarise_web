/**
 * Webhook Email Staging & Appointment Notification Context Helpers
 *
 * Isolates Phase 1 transactional email outbox staging (`PAYMENT_SUCCESS`,
 * `APPOINTMENT_BOOKED`, `PAYMENT_FAILED`) and shared appointment notification
 * context resolution so `handlers.ts` stays focused on state-machine transitions.
 */

import { AppointmentsType, type Prisma } from "@prisma/client";
import { z } from "zod";
import prisma, { type Tx } from "@/lib/prisma";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { nextSessionAhead } from "@/lib/appointments/calendar-links";
import { goHref } from "@/lib/dashboard/go";
import { planTypeWord } from "@/lib/labels/plan-labels";
import {
  prepareAppointmentBookedEmail,
  renderPaymentFailedEmail,
  renderPaymentSuccessEmail,
  stage as stageEmail,
  stageAppointmentBookedEmail,
  stageRenderFailure,
  type AppointmentBookedEmailArgs,
  type RenderedEmail,
  type StagedEmail,
  type StagedRecipientEmail,
} from "@/lib/email";
import { SENDERS } from "@/lib/email/config";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import {
  notifyAppointmentBooked,
  notifyPaymentSuccess,
  type StagedTrigger,
} from "@/lib/novu";
import {
  failureReasonLabel,
  planTitleOrSessionLabel,
} from "@/lib/novu/humanize";
import { appointmentItemHref, notificationHref } from "@/lib/novu/resolve-href";
import { notificationScope } from "@/lib/novu/workflows";
import { reportSentryError } from "@/lib/observability/report";
import { getAppUrl } from "@/lib/url";
import { PAID_UNALLOCATED_HOURS } from "@/lib/booking/lead-time";
import { readSoldPlanRoom } from "@/lib/booking/plan-start";
import {
  planShortfallOf,
  type PlanRoom,
  type PlanShortfall,
} from "@/schemas/plan-feasibility";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";

export type MoneyAsNumber<T> = T extends bigint
  ? number
  : T extends Date | Uint8Array
    ? T
    : T extends Array<infer U>
      ? Array<MoneyAsNumber<U>>
      : T extends object
        ? { [K in keyof T]: MoneyAsNumber<T[K]> }
        : T;

export type PaymentWithUser = MoneyAsNumber<
  Prisma.PaymentGetPayload<{
    include: {
      user: {
        include: { learnerProfile: true };
      };
    };
  }>
>;

export type StagedOutboxEmail = {
  staged: StagedEmail;
  message: RenderedEmail;
};

/** The booking with plan, host, organisation name and live occurrences (earliest first) that its notices name. */
export const APPOINTMENT_FOR_EMAILS_INCLUDE = {
  organization: { select: { name: true } },
  occurrences: {
    where: liveOccurrenceWhere,
    orderBy: { startsAt: "asc" },
    select: { startsAt: true, endsAt: true },
  },
  consultation: {
    include: {
      consultationPlan: {
        include: {
          expertProfile: {
            include: {
              user: true,
            },
          },
        },
      },
    },
  },
  mentorship: {
    include: {
      mentorshipPlan: {
        include: {
          expertProfile: {
            include: {
              user: true,
            },
          },
        },
      },
    },
  },
  webinar: {
    include: {
      webinarPlan: {
        include: {
          expertProfile: {
            include: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
  class: {
    include: {
      classPlan: {
        include: {
          expertProfile: {
            include: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
  trial: {
    select: {
      id: true,
      mentorshipPlan: {
        include: {
          expertProfile: {
            include: { user: { select: { id: true, name: true } } },
          },
        },
      },
    },
  },
} satisfies Prisma.AppointmentInclude;

/**
 * Loads the appointment with plan, expert user, organization name, and
 * live occurrences (earliest first) inside Phase 1 so both staged emails and
 * Phase 2 Novu notifications share a single query.
 */
export async function loadAppointmentForEmails(
  tx: Pick<Tx, "appointment">,
  appointmentId: string,
) {
  const appointment = await tx.appointment.findUnique({
    where: { id: appointmentId },
    include: APPOINTMENT_FOR_EMAILS_INCLUDE,
    relationLoadStrategy: "join",
  });

  if (!appointment) {
    reportSentryError(
      new Error(
        `Cannot send payment success email: appointment ${appointmentId} not found`,
      ),
      { subsystem: "payments", level: "warning" },
    );
    console.error(
      `Cannot send payment success email: appointment ${appointmentId} not found`,
    );
  }
  return appointment;
}

export type AppointmentForEmails = NonNullable<
  Awaited<ReturnType<typeof loadAppointmentForEmails>>
>;

/** The booking's plan, whichever kind it is, from any read that selected the five relations. */
export function planForEmails<C, M, W, K, T>(appointment: {
  consultation?: { consultationPlan: C } | null;
  mentorship?: { mentorshipPlan: M } | null;
  webinar?: { webinarPlan: W } | null;
  class?: { classPlan: K } | null;
  trial?: { mentorshipPlan: T } | null;
}) {
  return (
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    appointment.trial?.mentorshipPlan ??
    null
  );
}

const PLAN_NOTIF_SELECT = {
  select: {
    id: true,
    title: true,
    expertProfile: {
      select: { user: { select: { id: true, name: true } } },
    },
  },
} as const;

/**
 * Reuses the appointment context already loaded in Phase 1 when its nested plan
 * relation is populated, falling back to a narrow Phase 2 read only when absent.
 */
export async function resolveAppointmentNotificationContext(
  appointmentId: string,
  appointmentFromPhase1: AppointmentForEmails | null | undefined,
) {
  if (appointmentFromPhase1 && planForEmails(appointmentFromPhase1)) {
    return appointmentFromPhase1;
  }
  // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
  return prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      organizationId: true,
      organization: { select: { name: true } },
      consultation: { select: { consultationPlan: PLAN_NOTIF_SELECT } },
      mentorship: { select: { mentorshipPlan: PLAN_NOTIF_SELECT } },
      webinar: { select: { webinarPlan: PLAN_NOTIF_SELECT } },
      class: { select: { classPlan: PLAN_NOTIF_SELECT } },
      trial: { select: { mentorshipPlan: PLAN_NOTIF_SELECT } },
    },
  });
}

const emailAppointmentTypeSchema = z
  .enum(["consultation", "mentorship", "webinar", "class", "trial"])
  .catch("consultation");

export async function preparePaymentSuccessEmail(
  payment: PaymentWithUser,
  appointment: AppointmentForEmails,
  appointmentType: string,
): Promise<RenderedEmail | null> {
  const expertName =
    planForEmails(appointment)?.expertProfile?.user?.name || "Expert";

  try {
    return await renderPaymentSuccessEmail({
      email: payment.user.email || "",
      name: payment.user.name || "User",
      expertName,
      appointmentType: emailAppointmentTypeSchema.parse(
        planTypeWord(appointmentType),
      ),
      amount: payment.amountPaise,
      currency: SETTLEMENT_CURRENCY,
      dashboardUrl: `${getAppUrl()}${goHref("client", "appointments")}`,
      paymentReference: payment.id,
    });
  } catch (error) {
    reportSentryError(error, { subsystem: "payments", level: "warning" });
    console.error("Failed to render payment success email:", error);
    return null;
  }
}

export async function stagePaymentSuccessEmail(
  tx: Tx,
  payment: PaymentWithUser,
  appointment: AppointmentForEmails,
  appointmentType: string,
  preRendered?: RenderedEmail | null,
): Promise<StagedOutboxEmail | null> {
  const message =
    preRendered !== undefined
      ? preRendered
      : await preparePaymentSuccessEmail(payment, appointment, appointmentType);
  const entityRef = `payment:${payment.id}`;
  if (!message) {
    // The receipt is required: its render failure leaves a trace row, never a rollback.
    if (payment.user.email) {
      await stageRenderFailure(
        tx,
        { from: SENDERS.payments, to: payment.user.email },
        "PAYMENT_SUCCESS",
        entityRef,
      );
    }
    return null;
  }

  const staged = await stageEmail(message, "PAYMENT_SUCCESS", {
    tx,
    entityRef,
  });
  return staged ? { staged, message } : null;
}

/** Who booked: the paying user, or a free seat's holder, and the organisation that paid on its rails. */
export type Booker = Pick<PaymentWithUser, "userId"> & {
  user: Pick<PaymentWithUser["user"], "name">;
  paidBy?: string | null;
  /** A sold mentorship's first sessions that do not all fit; its expert alone reads it. */
  shortfall?: PlanShortfall | null;
};

/** The session a booked notice names: the next one, so a late joiner is not given a past date. */
const sessionToName = (appointment: AppointmentForEmails) =>
  nextSessionAhead(appointment.occurrences ?? []) ??
  appointment.occurrences?.[0] ??
  null;

/** A webinar or class seat: its host side hears once a day (`lib/booking/seats-sold-summary.ts`), not per seat. */
const isEventSeat = (appointment: AppointmentForEmails) =>
  Boolean(appointment.webinar || appointment.class);

/** A mentorship bought before any session exists: only its expert hears of it, to schedule them. */
function isPlanPurchase(
  appointment: AppointmentForEmails,
  appointmentType: string,
): boolean {
  return (
    appointmentType === AppointmentsType.MENTORSHIP &&
    !appointment.occurrences?.[0]?.startsAt
  );
}

/** The refund time of a plan paid at `paidAt` with no session set. */
const unsetRefundAt = (paidAt: Date) =>
  new Date(paidAt.getTime() + PAID_UNALLOCATED_HOURS * 3_600_000);

/** What the sale notice adds for a plan whose first sessions, counted at the sale, do not all fit. */
export const saleShortfall = (
  room: PlanRoom | null,
  paidAt: Date,
  free: boolean,
): PlanShortfall | null =>
  room && planShortfallOf(room, { refundAt: unsetRefundAt(paidAt), free });

/** The same for a captured order, counted from the sold plan now. A failed read leaves the notice without it. */
export async function readCaptureShortfall(
  appointment: AppointmentForEmails,
  appointmentType: string,
): Promise<PlanShortfall | null> {
  const { mentorship } = appointment;
  if (!mentorship || !isPlanPurchase(appointment, appointmentType)) return null;
  const now = new Date();
  try {
    return saleShortfall(
      await readSoldPlanRoom(prisma, mentorship.id, now),
      now,
      mentorship.mentorshipPlan.pricePaise === 0,
    );
  } catch (error) {
    reportSentryError(error, {
      subsystem: "payments",
      op: "capture.plan-shortfall",
      level: "warning",
    });
    return null;
  }
}

/** One purchase, one expert notice, whichever rail confirms the payment. */
export const mentorshipBoughtKey = (paymentId: string) =>
  `mentorship-bought:${paymentId}`;

function bookedEmailArgs(
  payment: Booker,
  appointment: AppointmentForEmails,
  appointmentType: string,
): AppointmentBookedEmailArgs | null {
  const subscribed = isPlanPurchase(appointment, appointmentType);
  const startsAt = sessionToName(appointment)?.startsAt ?? null;
  if (!startsAt && !subscribed) return null;
  const plan = planForEmails(appointment);
  const planTitle = planTitleOrSessionLabel(
    plan?.title ?? null,
    appointmentType,
  );
  return {
    appointmentId: appointment.id,
    learnerUserId: payment.userId,
    expertUserId: isEventSeat(appointment)
      ? null
      : (plan?.expertProfile?.user?.id ?? null),
    learnerName: payment.user.name || "User",
    expertName: plan?.expertProfile?.user?.name || "Expert",
    planTitle,
    appointmentType,
    startsAt,
    ...(subscribed ? { subscribed, shortfall: payment.shortfall } : {}),
    ...(payment.paidBy ? { paidBy: payment.paidBy } : {}),
    calendarSession: nextSessionAhead(appointment.occurrences),
    dashboardUrl: appointmentItemHref(appointment.id),
  };
}

/** Renders the booked notices before the capture or free-seat commit opens. */
export async function prepareBookedEmails(
  payment: Booker,
  appointment: AppointmentForEmails,
  appointmentType: string,
): Promise<PreparedSpecEmails | null> {
  const args = bookedEmailArgs(payment, appointment, appointmentType);
  return args ? prepareAppointmentBookedEmail(args) : null;
}

/** Stages `pre` when the in-transaction booking still matches it, else renders here. */
export async function stageBookedEmails(
  tx: Tx,
  payment: Booker,
  appointment: AppointmentForEmails,
  appointmentType: string,
  pre?: PreparedSpecEmails | null,
): Promise<StagedRecipientEmail[]> {
  const args = bookedEmailArgs(payment, appointment, appointmentType);
  return args ? stageAppointmentBookedEmail(tx, args, pre) : [];
}

export interface PaymentFailedInput {
  id: string;
  appointmentId: string | null;
  amountPaise: number;
  currency: string;
  user: { email: string | null; name: string | null };
  /** The gateway's reason (a code or its prose), never the plan description. */
  failureReason?: string | null;
}

export async function preparePaymentFailedEmail(
  payment: PaymentFailedInput,
  db: Pick<Tx, "appointment"> = prisma,
): Promise<RenderedEmail | null> {
  const expertUserSelect = {
    select: {
      expertProfile: {
        select: { user: { select: { name: true } } },
      },
    },
  } as const;
  // join-loading: allow webhook, job, sweep or post-commit notify read, not on a request path
  const appointment = payment.appointmentId
    ? await db.appointment.findUnique({
        where: { id: payment.appointmentId },
        select: {
          appointmentType: true,
          consultation: { select: { consultationPlan: expertUserSelect } },
          mentorship: { select: { mentorshipPlan: expertUserSelect } },
          webinar: { select: { webinarPlan: expertUserSelect } },
          class: { select: { classPlan: expertUserSelect } },
          trial: { select: { mentorshipPlan: expertUserSelect } },
        },
      })
    : null;

  if (!appointment) {
    reportSentryError(
      new Error(
        `Cannot send payment failure email: appointment not found for payment ${payment.id}`,
      ),
      { subsystem: "payments", level: "warning" },
    );
    console.error(
      `Cannot send payment failure email: appointment not found for payment ${payment.id}`,
    );
    return null;
  }

  const expertName =
    planForEmails(appointment)?.expertProfile?.user?.name || "Expert";
  // Only a 1:1 booking has a pay page to retry on; the rest open the payments list.
  const retryUrl =
    appointment.consultation || appointment.mentorship
      ? `${getAppUrl()}/checkout/pay/${payment.id}`
      : `${getAppUrl()}${goHref("client", "payments")}`;

  try {
    return await renderPaymentFailedEmail({
      email: payment.user.email || "",
      name: payment.user.name || "User",
      expertName,
      appointmentType: emailAppointmentTypeSchema.parse(
        planTypeWord(appointment.appointmentType),
      ),
      amount: payment.amountPaise,
      currency: payment.currency,
      retryUrl,
      failureReason: sentence(failureReasonLabel(payment.failureReason)),
    });
  } catch (error) {
    reportSentryError(error, { subsystem: "payments", level: "warning" });
    console.error("Failed to render payment failure email:", error);
    return null;
  }
}

function sentence(clause: string): string {
  return clause.charAt(0).toUpperCase() + clause.slice(1);
}

export async function stagePaymentFailedEmail(
  tx: Tx,
  payment: PaymentFailedInput,
  preRendered?: RenderedEmail | null,
): Promise<StagedOutboxEmail | null> {
  const message =
    preRendered !== undefined
      ? preRendered
      : await preparePaymentFailedEmail(payment, tx);
  if (!message) return null;

  const staged = await stageEmail(message, "PAYMENT_FAILED", {
    tx,
    entityRef: `payment:${payment.id}`,
  });
  return staged ? { staged, message } : null;
}

export async function stagePaymentSuccessBells(
  tx: Tx,
  payment: PaymentWithUser & Pick<Booker, "shortfall">,
  appointment: AppointmentForEmails,
  appointmentType: string,
): Promise<StagedTrigger[]> {
  const plan = planForEmails(appointment);
  const expertName = plan?.expertProfile?.user?.name || "Expert";
  const resolvedPlanTitle = planTitleOrSessionLabel(
    plan?.title ?? null,
    appointmentType,
  );

  const orgId = appointment.organizationId ?? null;
  const scope = notificationScope(orgId, appointment.organization?.name);
  const dashboardUrl = notificationHref(orgId, "appointments");

  const staged: StagedTrigger[] = [];

  const paymentTrigger = await notifyPaymentSuccess(
    payment.userId,
    {
      ...scope,
      amount: payment.amountPaise,
      currency: SETTLEMENT_CURRENCY,
      expertName,
      appointmentType,
      planTitle: resolvedPlanTitle,
      dashboardUrl,
    },
    { tx, dedupeKey: payment.id },
  );
  if (paymentTrigger?.staged) staged.push(paymentTrigger.staged);
  staged.push(
    ...(await stageBookedBells(
      tx,
      payment,
      appointment,
      appointmentType,
      isPlanPurchase(appointment, appointmentType)
        ? mentorshipBoughtKey(payment.id)
        : undefined,
    )),
  );
  return staged;
}

/**
 * The "you're booked" bell to the booker and, off a webinar or class seat, the expert. A free
 * seat passes its own key, so a rejoin is not taken for the first registration.
 */
export async function stageBookedBells(
  tx: Tx,
  payment: Booker,
  appointment: AppointmentForEmails,
  appointmentType: string,
  dedupeKey?: string,
): Promise<StagedTrigger[]> {
  const plan = planForEmails(appointment);
  const expertName = plan?.expertProfile?.user?.name || "Expert";
  const expertUserId = plan?.expertProfile?.user?.id;
  const resolvedPlanTitle = planTitleOrSessionLabel(
    plan?.title ?? null,
    appointmentType,
  );
  const orgId = appointment.organizationId ?? null;
  const scope = notificationScope(orgId, appointment.organization?.name);
  const dashboardUrl = notificationHref(orgId, "appointments");
  const staged: StagedTrigger[] = [];

  const notifUserIds = [payment.userId];
  if (
    expertUserId &&
    expertUserId !== payment.userId &&
    !isEventSeat(appointment)
  ) {
    notifUserIds.push(expertUserId);
  }

  const booked = {
    ...scope,
    appointmentId: appointment.id,
    appointmentType,
    expertName,
    learnerName: payment.user.name || "User",
    planTitle: resolvedPlanTitle,
    dashboardUrl,
  };
  const ring = async (
    userIds: string[],
    payload: Parameters<typeof notifyAppointmentBooked>[1],
  ) => {
    if (userIds.length === 0) return;
    const triggers = await notifyAppointmentBooked(
      userIds,
      payload,
      dedupeKey,
      {
        tx,
      },
    );
    // One staged row comes back per recipient of a batch; return each row once.
    for (const item of triggers ?? []) {
      if (item?.staged && !staged.some((row) => row.id === item.staged?.id)) {
        staged.push(item.staged);
      }
    }
  };
  const firstSlot = sessionToName(appointment);
  const hostIds = notifUserIds.filter((id) => id !== payment.userId);
  if (isPlanPurchase(appointment, appointmentType)) {
    await ring(hostIds, {
      ...booked,
      subscribed: true,
      shortfall: payment.shortfall,
    });
  } else if (!firstSlot?.startsAt) {
    console.log(
      JSON.stringify({
        event: "appointment_booked_notification_skipped_no_slots",
        appointmentId: appointment.id,
        bookerUserId: payment.userId,
        timestamp: new Date().toISOString(),
      }),
    );
  } else {
    const dated = { ...booked, dateTime: firstSlot.startsAt.toISOString() };
    if (payment.paidBy) {
      // Only the learner reads who paid, so their bell is a trigger of its own.
      await ring([payment.userId], { ...dated, paidBy: payment.paidBy });
      await ring(hostIds, dated);
    } else {
      await ring(notifUserIds, dated);
    }
  }

  return staged;
}
