// The buyer's notice that their request was declined, staged in the commit that records the decline.

import { AppointmentsType, PaymentStatus } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import { liveOccurrenceWhere } from "@/lib/appointments/occurrences";
import { notifyAppointmentCancelled } from "@/lib/novu/service";
import { notificationScope } from "@/lib/novu/workflows";
import { notificationHref } from "@/lib/novu/resolve-href";
import { goHref } from "@/lib/dashboard/go";
import { getAppUrl } from "@/lib/url";
import { planTitleOrSessionLabel } from "@/lib/novu/humanize";
import type { StagedNotificationBundle } from "@/lib/novu/stage-then-attempt";
import {
  prepareAppointmentCancelledEmail,
  stageAppointmentCancelledEmail,
  type AppointmentCancelledEmailArgs,
} from "@/lib/email/senders/booking";
import type { PreparedSpecEmails } from "@/lib/email/senders/shared";
import {
  declinedRequestMoneyText,
  type DeclinedRequestFunding,
} from "@/lib/notifications/refund-wording";
import {
  fundingRailForIntent,
  isPriceFreePayment,
} from "@/lib/payments/funding-rail";
import { reportSentryError } from "@/lib/observability/report";
import {
  declinedFunding,
  stampRejectionRefundOwed,
  type RejectionRefundPlan,
} from "./rejection-refund";

type RequestKind = "consultation" | "subscription";
type Decliner = "EXPERT" | "PLATFORM" | "LEARNER";

const PARTY = {
  select: { userId: true, user: { select: { name: true } } },
} as const;

const PLAN = {
  select: {
    title: true,
    expertProfile: { select: { user: { select: { name: true } } } },
  },
} as const;

const APPOINTMENT = {
  select: {
    id: true,
    organizationId: true,
    appointmentType: true,
    occurrences: {
      where: liveOccurrenceWhere,
      orderBy: { startsAt: "asc" },
      take: 1,
      select: { startsAt: true },
    },
    payments: {
      where: { paymentStatus: PaymentStatus.SUCCEEDED, deletedAt: null },
      orderBy: { createdAt: "desc" },
      take: 1,
      select: {
        paymentIntent: true,
        amountPaise: true,
        originalAmountPaise: true,
      },
    },
  },
} as const;

/** A request not yet scheduled has no appointment, so its kind names the session type. */
const REQUEST_TYPE = {
  consultation: AppointmentsType.CONSULTATION,
  subscription: AppointmentsType.MENTORSHIP,
} as const;

/** Everything the notice names, in one joined statement. */
async function readDeclinedRequest(
  db: Pick<Tx, "consultation" | "mentorship">,
  kind: RequestKind,
  requestId: string,
) {
  const row =
    kind === "consultation"
      ? await db.consultation.findUnique({
          where: { id: requestId },
          select: {
            requestedBy: PARTY,
            consultationPlan: PLAN,
            appointment: APPOINTMENT,
          },
          relationLoadStrategy: "join",
        })
      : await db.mentorship.findUnique({
          where: { id: requestId },
          select: {
            requestedBy: PARTY,
            mentorshipPlan: PLAN,
            appointment: APPOINTMENT,
          },
          relationLoadStrategy: "join",
        });
  if (!row?.requestedBy) return null;
  const plan =
    "consultationPlan" in row ? row.consultationPlan : row.mentorshipPlan;
  // Organisation funding rides the appointment, so a request without one is personal and unpaid.
  const appointment = row.appointment;
  const appointmentType = appointment?.appointmentType ?? REQUEST_TYPE[kind];
  const paid = appointment?.payments[0];
  return {
    requestId,
    buyerUserId: row.requestedBy.userId,
    buyerName: row.requestedBy.user.name,
    consultantName: plan?.expertProfile?.user?.name || "Your consultant",
    planTitle: planTitleOrSessionLabel(plan?.title ?? null, appointmentType),
    appointmentId: appointment?.id ?? null,
    appointmentType,
    organizationId: appointment?.organizationId ?? null,
    startsAt: appointment?.occurrences[0]?.startsAt ?? null,
    /** The money line the reject commit is expected to choose. */
    predictedFunding: (paid
      ? {
          rail: fundingRailForIntent(paid.paymentIntent),
          priceFree: isPriceFreePayment({
            paymentIntent: paid.paymentIntent,
            amountPaise: Number(paid.amountPaise),
            listPricePaise: Number(paid.originalAmountPaise),
          }),
          refundDue: true,
        }
      : null) satisfies DeclinedRequestFunding,
  };
}

type DeclinedRequest = NonNullable<
  Awaited<ReturnType<typeof readDeclinedRequest>>
>;

/** The decline read and its email rendered before the reject commit opens. */
export interface PreparedDeclineNotice {
  request: DeclinedRequest;
  emails: PreparedSpecEmails | null;
}

/** The buyer's own bookings: `auto` would open a buyer who is also an expert on their hosted side. */
function buyerBookingsHref(organizationId: string | null): string {
  return organizationId
    ? notificationHref(organizationId, "appointments")
    : `${getAppUrl()}${goHref("client", "appointments")}`;
}

function emailArgs(
  request: DeclinedRequest,
  actor: Decliner,
  moneyText: string | undefined,
): AppointmentCancelledEmailArgs {
  const buyer = [request.buyerUserId];
  return {
    declinedRequestId: request.requestId,
    userIds: buyer,
    startsAt: request.startsAt,
    cancelledBy: actor === "EXPERT" ? request.consultantName : "Familiarise",
    ...(moneyText ? { refundText: moneyText, refundUserIds: buyer } : {}),
    requiredFor: buyer,
    dashboardUrl: buyerBookingsHref(request.organizationId),
  };
}

/**
 * Reads the request and renders the email outside any transaction. Null when the read
 * fails; the reject commit then reads and renders in its own transaction instead.
 */
export async function prepareDeclineNotice(args: {
  kind: RequestKind;
  requestId: string;
  actor: Decliner;
}): Promise<PreparedDeclineNotice | null> {
  try {
    const request = await readDeclinedRequest(
      prisma,
      args.kind,
      args.requestId,
    );
    if (!request) return null;
    const moneyText = declinedRequestMoneyText(request.predictedFunding);
    return {
      request,
      emails: await prepareAppointmentCancelledEmail(
        emailArgs(request, args.actor, moneyText),
      ),
    };
  } catch (error) {
    reportSentryError(error, {
      subsystem: "bookings",
      op: "decline-notice.prepare",
      level: "warning",
    });
    return null;
  }
}

/** One decline, one bell: a re-staged decline of the same request is the same row. */
export const requestDeclinedKey = (requestId: string) =>
  `request-declined:${requestId}`;

/**
 * Stages the buyer's bell and email on the reject commit's transaction. The money line follows
 * the commit's own refund plan; the refund's receipt, not this notice, quotes an amount.
 */
async function stageDeclineNotice(
  tx: Tx,
  args: {
    kind: RequestKind;
    requestId: string;
    actor: Decliner;
    plan: RejectionRefundPlan | null;
    prepared: PreparedDeclineNotice | null;
  },
): Promise<StagedNotificationBundle> {
  if (args.actor === "LEARNER") return {};
  const request =
    args.prepared?.request ??
    (await readDeclinedRequest(tx, args.kind, args.requestId));
  if (!request) return {};
  const moneyText = declinedRequestMoneyText(declinedFunding(args.plan));
  const buyer = [request.buyerUserId];
  const bells = await notifyAppointmentCancelled(
    buyer,
    {
      ...notificationScope(request.organizationId),
      ...(request.appointmentId
        ? { appointmentId: request.appointmentId }
        : {}),
      appointmentType: request.appointmentType,
      consultantName: request.consultantName,
      consulteeName: request.buyerName || "Consultee",
      planTitle: request.planTitle,
      ...(request.startsAt ? { dateTime: request.startsAt.toISOString() } : {}),
      dashboardUrl: buyerBookingsHref(request.organizationId),
      cancelledBy: args.actor === "EXPERT" ? "consultant" : "system",
      declined: true,
      ...(moneyText ? { moneyText } : {}),
    },
    requestDeclinedKey(args.requestId),
    {
      tx,
      entityRef: `request:${args.requestId}`,
      required: { kind: "REQUEST_DECLINED", recipients: buyer },
    },
  );
  const emails = await stageAppointmentCancelledEmail(
    tx,
    emailArgs(request, args.actor, moneyText),
    args.prepared?.emails,
  );
  return {
    bells: bells.map((bell) => bell.staged),
    emails: [{ rows: emails, emailType: "APPOINTMENT_CANCELLED" }],
  };
}

/** A commit that is not a decline: no refund owed, no notice staged. */
export const NO_DECLINE = { rejectionPlan: null, declineNotice: null } as const;

/** Every decline door's commit: stamps the refund owed, then stages the buyer's notice from that plan. */
export async function stageDeclineTx(
  tx: Tx,
  args: {
    kind: RequestKind;
    requestId: string;
    actor: Decliner;
    prepared: PreparedDeclineNotice | null;
  },
): Promise<{
  rejectionPlan: RejectionRefundPlan | null;
  declineNotice: StagedNotificationBundle;
}> {
  const { kind, requestId, actor } = args;
  const rejectionPlan = await stampRejectionRefundOwed(tx, {
    kind,
    requestId,
    actor,
  });
  const declineNotice = await stageDeclineNotice(tx, {
    ...args,
    plan: rejectionPlan,
  });
  return { rejectionPlan, declineNotice };
}
