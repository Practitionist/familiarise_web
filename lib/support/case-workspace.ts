import { CONDUCT_REMOVAL_CATEGORY } from "./case-topic";
import type { Prisma, SupportCaseStatus } from "@prisma/client";
import { z } from "zod";
import prisma from "@/lib/prisma";
import { findUserIssues } from "@/lib/observability/sentry-issues";
import type {
  CaseBooking,
  CaseBookingFacts,
  StaffCasePayment,
  CaseWorkspace,
} from "@/types/support-case";
import { listStatusFacts } from "@/lib/appointments/list-status-facts";
import { PARKED_SESSIONS_COUNT } from "@/lib/booking/awaiting-decision";
import type { OpenRescheduleProposal } from "@/lib/appointments/learner-affordances";
import { toDate } from "@/lib/appointments/view-model";
import { RESCHEDULE_OPEN_STATUSES } from "@/lib/booking/transitions";
import { withLapsedMoveRestored } from "@/lib/appointments/lapsed-move";
import { caseKeyOf, type CaseRef } from "./case-key";
import { bookingPaymentWhere } from "./case-payment";
import { isPresenterAuthoredMessage } from "./case-message-actor";
import { PLAN_TITLE_SELECT, planTitle } from "./case-read";
import { ticketTopic } from "./case-topic";
import { effectiveResolutionDueAt, slaStateOf } from "./sla";
import { readableCaseEvent } from "./case-event-copy";
import { fundingRailForIntent } from "@/lib/payments/funding-rail";
import { SETTLEMENT_CURRENCY } from "@/lib/payments/settlement-currency";
export const TIMELINE_LIMIT = 200;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

const BOOKING_SELECT = {
  id: true,
  ...PLAN_TITLE_SELECT,
  consultation: {
    select: {
      status: true,
      bookingSource: true,
      requestedBy: { select: { user: { select: { name: true } } } },
      consultationPlan: {
        select: {
          title: true,
          expertProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  },
  mentorship: {
    select: {
      status: true,
      bookingSource: true,
      requestedBy: { select: { user: { select: { name: true } } } },
      mentorshipPlan: {
        select: {
          title: true,
          expertProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  },
  trial: {
    select: {
      status: true,
      learnerProfile: { select: { user: { select: { name: true } } } },
      mentorshipPlan: {
        select: {
          title: true,
          expertProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  },
  webinar: {
    select: {
      status: true,
      webinarPlan: {
        select: {
          title: true,
          expertProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  },
  class: {
    select: {
      status: true,
      classPlan: {
        select: {
          title: true,
          expertProfile: { select: { user: { select: { name: true } } } },
        },
      },
    },
  },
  occurrences: {
    orderBy: { startsAt: "asc" },
    // The release flags let a lapsed move read as the original.
    select: {
      startsAt: true,
      isTentative: true,
      completionStatus: true,
      deletedAt: true,
    },
  },
} as const;

/**
 * `requesterName` fills the learner for a class or webinar: those hold no
 * per-seat requester, and the case's requester is the attendee.
 */
export async function readCaseBooking(
  appointmentId: string,
  requester: { id: string; name: string | null },
  grants: { showPayment: boolean } = { showPayment: true },
): Promise<CaseBooking | null> {
  const requesterName = requester.name;
  const stored = await prisma.appointment.findUnique({
    relationLoadStrategy: "join",
    where: { id: appointmentId },
    select: {
      ...BOOKING_SELECT,
      _count: { select: PARKED_SESSIONS_COUNT },
      // The requester's own seat: a removed or departed attendee's booking is not the event's.
      participants: {
        where: { userId: requester.id, role: "LEARNER" },
        select: { status: true },
        orderBy: { id: "asc" },
        take: 1,
      },
      // The requester's own payment on a class or webinar; any payment on a 1:1.
      payments: {
        where: {
          deletedAt: null,
          OR: [
            { userId: requester.id },
            { appointment: { webinarId: null, classId: null } },
          ],
        },
        select: {
          paymentStatus: true,
          expiresAt: true,
          amountPaise: true,
          // Landed refunds only, as the lists read them.
          refunds: {
            where: { status: "SUCCEEDED", deletedAt: null },
            select: { amountPaise: true, updatedAt: true },
          },
        },
      },
      rescheduleRequests: {
        where: { status: { in: RESCHEDULE_OPEN_STATUSES } },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: {
          id: true,
          status: true,
          reason: true,
          expiresAt: true,
          originStatus: true,
          initiatorRole: true,
          initiatedById: true,
          proposedTimes: {
            orderBy: { startsAt: "asc" },
            take: 1,
            select: { startsAt: true, endsAt: true },
          },
        },
      },
    },
  });
  if (!stored) return null;
  // A lapsed open move reads as the original, as the lists restore it.
  const a = withLapsedMoveRestored(stored);
  const expert =
    a.consultation?.consultationPlan.expertProfile?.user?.name ??
    a.mentorship?.mentorshipPlan.expertProfile?.user?.name ??
    a.trial?.mentorshipPlan.expertProfile?.user?.name ??
    a.webinar?.webinarPlan.expertProfile?.user?.name ??
    a.class?.classPlan.expertProfile?.user?.name ??
    null;
  const learner =
    a.consultation?.requestedBy.user?.name ??
    a.mentorship?.requestedBy.user?.name ??
    a.trial?.learnerProfile.user?.name ??
    (a.class || a.webinar ? requesterName : null);
  return {
    appointmentId: a.id,
    kind: a.appointmentType,
    title: planTitle(a),
    expertName: expert,
    learnerName: learner,
    firstStartsAt: iso(a.occurrences[0]?.startsAt),
    lastStartsAt: iso(a.occurrences.at(-1)?.startsAt),
    status:
      a.consultation?.status ??
      a.mentorship?.status ??
      a.trial?.status ??
      a.class?.status ??
      a.webinar?.status ??
      null,
    seatStatus: a.participants[0]?.status ?? null,
    facts: {
      ...caseStatusFacts(a, grants.showPayment),
      parkedSessions: a._count.occurrences,
    },
  };
}

/** The list-status facts the other screens read, serialised for the drawer. */
function caseStatusFacts(
  a: {
    id: string;
    consultation: { bookingSource: string } | null;
    mentorship: { bookingSource: string } | null;
    payments: {
      paymentStatus: string;
      expiresAt: Date | null;
      amountPaise: number;
      refunds: { amountPaise: number; updatedAt: Date }[];
    }[];
    rescheduleRequests: OpenRescheduleProposal[];
  },
  showPayment: boolean,
): CaseBookingFacts {
  const facts = listStatusFacts(a, []);
  const r = facts.reschedule;
  return {
    source:
      a.consultation?.bookingSource ?? a.mentorship?.bookingSource ?? null,
    // Payment state is payments.read only; without it the status derives from the rest.
    ...(showPayment
      ? {
          paid: !!facts.paid,
          payDeadline: facts.payDeadline
            ? iso(toDate(facts.payDeadline))
            : null,
          payLapsed: !!facts.payLapsed,
          refunded: facts.refunded
            ? {
                paise: facts.refunded.paise,
                paidPaise: facts.refunded.paidPaise,
                currency: facts.refunded.currency,
                at: facts.refunded.at ? iso(toDate(facts.refunded.at)) : null,
              }
            : null,
        }
      : {}),
    reschedule: r
      ? {
          by: r.by,
          proposedStartsAt: r.proposedStartsAt
            ? iso(toDate(r.proposedStartsAt))
            : null,
          originalStartsAt: null,
          releasedFirst: r.releasedFirst,
          expiresAt: r.expiresAt ? iso(toDate(r.expiresAt)) : null,
        }
      : null,
  };
}

async function readPaymentWhere(
  where: Prisma.PaymentWhereInput | null,
): Promise<StaffCasePayment | null> {
  if (!where) return null;
  const p = await prisma.payment.findFirst({
    where,
    orderBy: { id: "asc" },
    select: {
      id: true,
      amountPaise: true,
      paymentStatus: true,
      createdAt: true,
      paymentIntent: true,
      user: { select: { id: true, name: true } },
      organization: { select: { name: true } },
    },
  });
  if (!p) return null;
  const rail = fundingRailForIntent(p.paymentIntent);
  const payer = rail === "INTERNAL" ? p.organization : p.user;
  return {
    id: p.id,
    amountPaise: Number(p.amountPaise),
    currency: SETTLEMENT_CURRENCY,
    status: p.paymentStatus,
    createdAt: p.createdAt.toISOString(),
    rail,
    buyerId: p.user.id,
    payerName: payer?.name ?? null,
  };
}

/** The payment of the customer's own case; whose payment it is stays with staff. */
export async function readPayment(
  paymentId: string | null,
): Promise<Omit<StaffCasePayment, "buyerId"> | null> {
  const payment = await readPaymentWhere(paymentId ? { id: paymentId } : null);
  if (!payment) return null;
  const { buyerId: _staffOnly, ...own } = payment;
  return own;
}

/** A removal case's decision deadline, shown only while the case is open and undecided. */
export function removalReviewDueAt(c: {
  category: string | null;
  status: SupportCaseStatus;
  closedAt: Date | null;
  statutoryDueAt: Date | null;
  decisions: { id: string }[];
}): string | null {
  if (c.category !== CONDUCT_REMOVAL_CATEGORY) return null;
  if (c.status === "CLOSED" || c.closedAt || c.decisions.length > 0) {
    return null;
  }
  return iso(c.statutoryDueAt);
}

export interface WorkspaceGrants {
  showContact: boolean;
  showPayment: boolean;
  /** The requester's recent application errors: read and sent only to a viewer who can escalate to engineering. */
  showErrors: boolean;
}

export async function readCaseWorkspace(
  ref: CaseRef,
  grants: WorkspaceGrants,
): Promise<CaseWorkspace | null> {
  if (ref.kind !== "case") return null;
  const caseId = ref.id;
  // join-loading: allow negative take under join loading needs a parity check first
  const c = await prisma.supportCase.findFirst({
    where: { id: caseId, deletedAt: null },
    include: {
      requester: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          createdAt: true,
        },
      },
      assignedTo: { select: { id: true, name: true } },
      organization: { select: { id: true, name: true } },
      subjects: { orderBy: { id: "asc" } },
      messages: {
        orderBy: { seq: "asc" },
        take: -(TIMELINE_LIMIT + 1),
        include: { authorUser: { select: { name: true } } },
      },
      events: {
        orderBy: { createdAt: "desc" },
        take: 100,
        include: { actor: { select: { name: true } } },
      },
      decisions: { select: { id: true }, take: 1 },
    },
  });
  if (!c) return null;
  const paymentId =
    c.subjects.find((s) => s.subjectType === "PAYMENT")?.subjectId ?? null;
  const casePaymentWhere = paymentId
    ? { id: paymentId }
    : bookingPaymentWhere(c);
  const [booking, payment, pastCases, sentryIssues, duplicates] =
    await Promise.all([
      c.appointmentId
        ? readCaseBooking(
            c.appointmentId,
            { id: c.requesterUserId, name: c.requester.name },
            { showPayment: grants.showPayment },
          )
        : null,
      grants.showPayment ? readPaymentWhere(casePaymentWhere) : null,
      prisma.supportCase.findMany({
        where: {
          requesterUserId: c.requesterUserId,
          id: { not: c.id },
          deletedAt: null,
        },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, title: true, status: true, createdAt: true },
      }),
      grants.showErrors
        ? findUserIssues({ userId: c.requesterUserId, limit: 5 })
        : undefined,
      c.appointmentId || paymentId
        ? prisma.supportCase.findMany({
            where: {
              deletedAt: null,
              id: { not: c.id },
              requesterUserId: c.requesterUserId,
              status: { notIn: ["RESOLVED", "CLOSED"] },
              OR: [
                ...(c.appointmentId
                  ? [{ appointmentId: c.appointmentId }]
                  : []),
                ...(paymentId
                  ? [
                      {
                        subjects: {
                          some: {
                            subjectType: "PAYMENT" as const,
                            subjectId: paymentId,
                          },
                        },
                      },
                    ]
                  : []),
              ],
            },
            take: 5,
            select: {
              id: true,
              referenceNumber: true,
              title: true,
              status: true,
            },
          })
        : [],
    ]);
  const messages = c.messages.slice(-TIMELINE_LIMIT);
  // An anonymous complainant's case is held by a system user with no phone.
  const accountPhone = c.externalRequesterEmail ? null : c.requester.phone;
  const requesterPhone = c.callbackPhone ?? accountPhone;
  return {
    key: caseKeyOf({ kind: "case", id: c.id }),
    kind: "case",
    caseId: c.id,
    subject: c.title,
    reference: c.referenceNumber,
    topic: ticketTopic(c),
    status: c.status,
    priority: c.priority,
    channel: c.activeChannel,
    effectiveResolutionDueAt: iso(effectiveResolutionDueAt(c)),
    assignee: c.assignedTo,
    sla: slaStateOf(c),
    ackDueAt: iso(c.ackDueAt),
    resolutionDueAt: iso(c.resolutionDueAt),
    reviewDueAt: removalReviewDueAt(c),
    lastMessageAt: iso(c.lastMessageAt),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    handoffSummary: c.description || null,
    duplicateOpenCases: duplicates.map((d) => ({
      id: d.id,
      reference: d.referenceNumber,
      title: d.title,
      status: d.status,
    })),
    events: c.events.reverse().map((e) => ({
      id: e.id,
      kind: e.kind,
      ...readableCaseEvent(e),
      note: e.note,
      actorName: e.actor?.name ?? null,
      createdAt: e.createdAt.toISOString(),
    })),
    botPromises: [
      ...new Set(
        c.messages.flatMap((message) => {
          if (message.sender !== "BOT" && message.sender !== "SYSTEM")
            return [];
          const parsed = z
            .object({ promises: z.array(z.string()) })
            .safeParse(message.metadata);
          return parsed.success ? parsed.data.promises : [];
        }),
      ),
    ],
    person: {
      id: c.requester.id,
      name: c.externalRequesterName ?? c.requester.name,
      role: c.requester.role,
      email: grants.showContact
        ? (c.externalRequesterEmail ?? c.requester.email)
        : null,
      phone: grants.showContact ? requesterPhone : null,
      callbackRequested: Boolean(c.callbackPhone),
      joinedAt: c.requester.createdAt.toISOString(),
    },
    booking,
    payment,
    organization: c.organization,
    pastCases: pastCases.map((p) => ({
      key: caseKeyOf({ kind: "case", id: p.id }),
      subject: p.title,
      status: p.status,
      at: p.createdAt.toISOString(),
    })),
    sentryIssues,
    timeline: messages.map((m) => ({
      id: m.id,
      seq: m.seq,
      author: m.sender,
      authorName: m.authorUser?.name ?? null,
      body: m.body,
      internal: m.isInternal,
      actorKind: isPresenterAuthoredMessage(m.metadata)
        ? ("PRESENTER" as const)
        : undefined,
      at: m.createdAt.toISOString(),
    })),
    hasMore: c.messages.length > TIMELINE_LIMIT,
    nextBeforeSeq: messages[0]?.seq ?? null,
    attachments: [],
  };
}
