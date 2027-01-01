/**
 * Import first in a suite about a booking its member pays whole: an organisation that pays by invoice or wallet has none left
 * in its limit, so its own payment is ₹0 and the member is charged the price, a 10% surcharge and the GST on it. One
 * consultation, one webinar seat, or one class seat of 4 sessions; ₹1,000 a session before GST.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

import "./harness-overage-door";
import "../booking/harness-cancel-route";
import {
  book,
  type CheckoutBody,
  ofOrg,
  poolMember,
  type PoolTerms,
  seatMember,
  type SeatTerms,
} from "./harness-mentorship-limit";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { runPlatformCancel } from "../../../app/api/staff/appointments/platform-cancel";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { leaveEventSeat } from "../../../lib/booking/seat-leave";
import prisma from "../../../lib/prisma";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidents } from "../../../scripts/appointments/settle-platform-incidents";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import { banLearner, sweepOwed } from "../booking/harness-ban";
import {
  previewedCancel,
  shownCancelBody,
} from "../booking/harness-cancel-quote";
import {
  classCheckoutInput,
  seedClassUnderWay,
} from "../booking/harness-class-series";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";
import { declareOver } from "../booking/harness-incident";
import { leaveAsShown, shownSeatTerms } from "../booking/harness-seat-leave";
import { seatCheckoutInput, seedWebinar } from "../booking/harness-seats";
import { sessionUser } from "../booking/harness-session";
import { seedUser } from "../seed";
import { addressedOrg, allFindingsOf, pay } from "./harness-member-charge";
import { topUp } from "./harness-extra-session";
import { asked, side } from "./harness-member-plan";

/** One session's price with its GST, and what the member is charged for it. */
export const PRICE = 118_000;
export const CHARGE = 131_924;
/** The expert's pay for one session. */
export const PAY = 80_000;

const DAY_MS = 24 * HOUR_MS;

/** How the sponsor pays, which it does for none of these bookings. */
export type Rail = "INVOICE" | "WALLET";
/** What a wallet sponsor's wallet holds before the booking. */
export const WALLET = 1_000_000;

/** What the programme covers: `limit` sessions, or a budget of `leftPaise`. */
export type Cover =
  { limit: number; terms: SeatTerms } | { leftPaise?: number; pool: PoolTerms };
const coveredBy = (cover: Cover) =>
  "limit" in cover
    ? seatMember(cover.limit, cover.terms)
    : poolMember({
        ...cover.pool,
        creditBudgetPaise: cover.leftPaise ?? 10_000_000,
      });

/** A member of a sponsor that pays by `rail`; its wallet holds `walletPaise`. */
export async function sponsoredBy(
  rail: Rail,
  cover: Cover,
  walletPaise = WALLET,
) {
  const member = await coveredBy(cover);
  await addressedOrg(member);
  await prisma.billingAccount.updateMany({
    where: { ownerOrgId: member.orgId },
    data: { fundingSource: rail, walletBalancePaise: null },
  });
  if (rail === "WALLET" && walletPaise > 0) await topUp(member, walletPaise);
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: member.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  return member;
}

async function bookedBy(body: CheckoutBody, paid: boolean, rail: Rail) {
  const member = await sponsoredBy(rail, {
    limit: 0,
    terms: { overageBehavior: "CHARGE_MEMBER" },
  });
  await book(member, body);
  const charge = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: { not: null } },
    select: {
      id: true,
      amountPaise: true,
      overageEvents: { select: { id: true } },
      parentPayment: {
        select: { id: true, appointmentId: true, amountPaise: true },
      },
    },
  });
  const { parentPayment } = charge;
  if (!parentPayment?.appointmentId) throw new Error("no booking");
  if (paid) await pay({ sideId: charge.id });
  return {
    ...member,
    sideId: charge.id,
    chargePaise: charge.amountPaise,
    eventIdOfCharge: charge.overageEvents[0].id,
    parentId: parentPayment.id,
    parentPaise: parentPayment.amountPaise,
    appointmentId: parentPayment.appointmentId,
  };
}

const key = () => `member-paid-${randomUUID()}`;
export const KINDS = {
  async consultation(paid: boolean, rail: Rail = "INVOICE") {
    const host = await seedHost();
    await publishEveryHour(host);
    const { id } = await seedConsultationPlan(host, "Career call");
    const body = consultationCheckout(id, futureAt(6, 10), key());
    return {
      ...(await bookedBy(body, paid, rail)),
      host,
      kind: "consultation" as const,
      eventId: "",
    };
  },
  async webinar(paid: boolean, rail: Rail = "INVOICE", price = 100_000) {
    const event = await seedWebinar({
      capacity: 20,
      price,
    });
    const { webinarPlan } = await prisma.webinar.findUniqueOrThrow({
      where: { id: event.webinarId },
      select: {
        webinarPlan: {
          select: { expertProfile: { select: { id: true, userId: true } } },
        },
      },
    });
    const { id: expertProfileId, userId } = webinarPlan.expertProfile!;
    const body = seatCheckoutInput(event, key()) as CheckoutBody;
    return {
      ...(await bookedBy(body, paid, rail)),
      host: { userId, expertProfileId },
      kind: "webinar" as const,
      eventId: event.webinarId,
    };
  },
  async class(paid: boolean, rail: Rail = "INVOICE") {
    const host = await seedHost();
    await prisma.expertProfile.update({
      where: { id: host.expertProfileId },
      data: { verificationStatus: "VERIFIED" },
    });
    const cls = await seedClassUnderWay(host, {
      price: 400_000,
      sessions: 4,
      delivered: 0,
    });
    const { classPlanId } = await prisma.class.findUniqueOrThrow({
      where: { id: cls.classId },
      select: { classPlanId: true },
    });
    const body = await classCheckoutInput({ ...cls, classPlanId }, key());
    return {
      ...(await bookedBy(body as CheckoutBody, paid, rail)),
      host,
      kind: "class" as const,
      eventId: cls.classId,
    };
  },
};
export type Kind = keyof typeof KINDS;
export type PaidWhole = Awaited<ReturnType<(typeof KINDS)[Kind]>>;

/** Puts the booking's first session `hours` from now. */
export async function moveFirst({ appointmentId }: PaidWhole, hours: number) {
  const first = await prisma.appointmentOccurrence.findFirstOrThrow({
    where: { appointmentId },
    orderBy: { startsAt: "asc" },
    select: { id: true },
  });
  const startsAt = new Date(Date.now() + hours * HOUR_MS + 60_000);
  await prisma.appointmentOccurrence.update({
    where: { id: first.id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  return { id: first.id, startsAt };
}

/** The first session ended three hours ago, long after the booking; `judged` false leaves its outcome unknown. */
export async function endFirst(c: PaidWhole, judged = true) {
  const session = await moveFirst(c, -3);
  const joinedAt = new Date(Date.now() - 90 * DAY_MS);
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: c.appointmentId },
    data: { createdAt: joinedAt, holdStartedAt: null },
  });
  await prisma.payment.update({
    where: { id: c.parentId },
    data: { createdAt: joinedAt },
  });
  if (!judged) {
    await prisma.appointmentOccurrence.update({
      where: { id: session.id },
      data: {
        completionStatus: "UNVERIFIED",
        outcome: "INCONCLUSIVE",
        outcomeAt: new Date(),
      },
    });
  }
  return session;
}

/** The 14 days for a make-up run out, and the jobs that settle a missed session run. */
async function noMakeUp({ appointmentId }: PaidWhole) {
  const past = new Date(Date.now() - 20 * DAY_MS);
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId, voidedAt: { not: null } },
    data: { voidedAt: past },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId, outcomeConfirmedAt: { not: null } },
    data: { outcomeConfirmedAt: past },
  });
  await prisma.incidentRemedy.updateMany({
    data: { dueAt: new Date(Date.now() - HOUR_MS) },
  });
  await settleCancelledSessions();
  await settlePlatformIncidents();
}

/** What a door showed: what goes back to the member, and what they are no longer asked. */
export type Shown = {
  booking: number;
  back: number;
  cancelled: number;
  /** One total for every seat of a webinar or a class. */
  wholeEvent?: true;
} | null;

const shownOf = (quote: Awaited<ReturnType<typeof previewedCancel>>): Shown =>
  quote.paid === false
    ? null
    : {
        booking: quote.estimatedRefundPaise,
        back: quote.memberRefundPaise ?? 0,
        cancelled: quote.memberCancelledPaise ?? 0,
        ...(quote.wholeEvent && { wholeEvent: true as const }),
      };

export const learnerOf = (c: PaidWhole) => ({
  id: c.userId,
  role: "USER" as const,
  learnerProfileId: c.learnerProfileId,
  expertProfileId: null,
});
export const expertOf = (c: PaidWhole) => ({
  id: c.host.userId,
  role: "USER" as const,
  learnerProfileId: null,
  expertProfileId: c.host.expertProfileId,
});

/** Posts a cancel with exactly `body`. */
export async function postCancel(appointmentId: string, body: object) {
  const res = await cancelRoute(
    new NextRequest("http://localhost/api/cancel", {
      method: "POST",
      body: JSON.stringify({ reason: "OTHER", ...body }),
    }),
    { params: Promise.resolve({ appointmentId }) },
  );
  return { status: res.status, body: await res.json() };
}

/** A cancel as the dialog sends it. */
export async function cancelAs(
  c: PaidWhole,
  user: ReturnType<typeof learnerOf> | ReturnType<typeof expertOf>,
): Promise<Shown> {
  sessionUser.current = user;
  const shown = shownOf(await previewedCancel(c.appointmentId));
  const { status, body } = await postCancel(
    c.appointmentId,
    await shownCancelBody(c.appointmentId),
  );
  if (status !== 200) throw new Error(JSON.stringify(body));
  return shown;
}

/** Our team cancels the booking from the back office; answers what the staff limit judged too. */
export async function platformCancel(
  c: PaidWhole,
  role: "ADMIN" | "STAFF" = "ADMIN",
) {
  const { userId } = await seedUser(role);
  sessionUser.current = {
    id: userId,
    role,
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    name: "Ops",
  };
  sessionUser.privileged = true;
  try {
    const shown = shownOf(await previewedCancel(c.appointmentId));
    const { release, charges } = await runPlatformCancel(
      c.appointmentId,
      {
        reason: "OTHER",
        expectedRefundPaise: 0,
        ...(await shownCancelBody(c.appointmentId)),
      },
      {
        actor: { userId, role },
        opsActionId: randomUUID(),
        recordIntent: async () => {},
      },
    );
    await release();
    return { shown, charges };
  } finally {
    sessionUser.privileged = false;
  }
}

async function ruled(
  c: PaidWhole,
  outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE",
): Promise<Shown> {
  const { id } = await endFirst(c, false);
  await overturnSessionOutcome({
    occurrenceId: id,
    outcome,
    actorUserId: c.host.userId,
  });
  await noMakeUp(c);
  return null;
}
async function seatShown(c: PaidWhole): Promise<Shown> {
  const shown = await shownSeatTerms(seatOf(c));
  return {
    booking: shown.expectedRefundPaise ?? 0,
    back: shown.expectedMemberRefundPaise ?? 0,
    cancelled: shown.expectedMemberCancelledPaise ?? 0,
  };
}
const seatOf = (c: PaidWhole) => ({
  kind: c.kind === "class" ? ("class" as const) : ("webinar" as const),
  eventId: c.eventId,
  userId: c.userId,
});
const none = async (door: Promise<unknown>): Promise<Shown> => {
  await door;
  return null;
};

/** Every way such a booking ends early or loses a session; answers what the door showed first, where it shows a figure. */
export const DOORS = {
  "the learner cancels 6 days before": (c: PaidWhole) =>
    cancelAs(c, learnerOf(c)),
  "the learner cancels 10 hours before": async (c: PaidWhole) => {
    await moveFirst(c, 10);
    return cancelAs(c, learnerOf(c));
  },
  "the learner cancels 1 hour before": async (c: PaidWhole) => {
    await moveFirst(c, 1);
    return cancelAs(c, learnerOf(c));
  },
  "the learner leaves": async (c: PaidWhole) => {
    const shown = await seatShown(c);
    await leaveAsShown(seatOf(c));
    return shown;
  },
  "the expert cancels": (c: PaidWhole) => cancelAs(c, expertOf(c)),
  "our team cancels": async (c: PaidWhole) => (await platformCancel(c)).shown,
  "the expert was absent": (c: PaidWhole) => ruled(c, "HOST_ABSENT"),
  "a session was lost to our side": (c: PaidWhole) =>
    ruled(c, "PLATFORM_OUTAGE"),
  "an incident was declared": async (c: PaidWhole) => {
    const { startsAt } = await endFirst(c);
    await declareOver(startsAt, c.host.userId);
    await noMakeUp(c);
    return null;
  },
  "the organiser removes the learner": (c: PaidWhole) =>
    none(
      leaveEventSeat({
        ...seatOf(c),
        actorUserId: c.host.userId,
        isSelfLeave: false,
      }),
    ),
  "the learner is banned": (c: PaidWhole) => none(banLearner(c.userId)),
  "the expert is banned": (c: PaidWhole) => none(banLearner(c.host.userId)),
};
export type Door = keyof typeof DOORS;

/** What a booking's payment gave back in all, by the refund rows on it. */
export const refundRows = async ({ parentId }: Pick<PaidWhole, "parentId">) =>
  prisma.refund.findMany({
    where: { paymentId: parentId },
    orderBy: { createdAt: "asc" },
    select: { id: true, amountPaise: true, purpose: true, metadata: true },
  });

/** Sends what is owed, then reads every side of the booking. */
export async function stateOf(c: PaidWhole) {
  await sweepOwed(c.parentId);
  await sweepOwed(c.sideId);
  const { status, back } = await side(c);
  const earnings = await prisma.expertEarnings.findMany({
    where: { paymentId: { in: [c.parentId, c.sideId] } },
    select: { expertSharePaise: true, refundedSharePaise: true },
  });
  const parent = await prisma.payment.findUniqueOrThrow({
    where: { id: c.parentId },
    select: { amountPaise: true, refundOwedKey: true },
  });
  const { engagementsUsed: used, overageCount: past } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(c.orgId),
      select: { engagementsUsed: true, overageCount: true },
    });
  return {
    memberBack: back,
    stillAsked: status === "SUCCEEDED" ? [] : await asked(c),
    told: (
      await prisma.notificationOutbox.findMany({
        where: {
          workflowId: "general-announcement",
          entityRef: `overage:${c.eventIdOfCharge}`,
          recipients: { has: c.userId },
        },
        select: { id: true },
      })
    ).length,
    pay: earnings.reduce(
      (sum, e) =>
        sum + Number(e.expertSharePaise) - Number(e.refundedSharePaise),
      0,
    ),
    used,
    past,
    booking: parent.amountPaise,
    owed: parent.refundOwedKey,
    findings: await allFindingsOf(c),
  };
}
