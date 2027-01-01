/**
 * Import first in a suite about sessions past an organisation's limit: a mentorship booked and metered through the real
 * doors, what its sessions go through, and what the organisation bears of it. Each session costs ₹3,000.00.
 */
import { randomUUID } from "node:crypto";
import type { FundingSource } from "@prisma/client";
import { NextRequest } from "next/server";
import { expect } from "vitest";

import "./harness-overage-door";
import "../booking/harness-cancel-route";
import {
  book,
  type Member,
  mentorship,
  ofOrg,
  place,
  poolMember,
  type PoolTerms,
  seatMember,
  type SeatTerms,
} from "./harness-mentorship-limit";
import { POST as cancelRoute } from "../../../app/api/appointments/[appointmentId]/cancel/route";
import { overturnSessionOutcome } from "../../../lib/backoffice/session-outcomes";
import { allocate } from "../../../lib/booking/allocation";
import {
  planRefundBasis,
  removePlanSessions,
} from "../../../lib/booking/plan-refund";
import { dropSessionToPlan } from "../../../lib/booking/session-drop";
import { returnSessionToPlan } from "../../../lib/booking/session-return";
import { sessionCountShares } from "../../../lib/payments/billing/plan-payers-read";
import { refundBookingPayment } from "../../../lib/payments/operations/booking-refund";
import prisma from "../../../lib/prisma";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { HOUR_MS } from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";
import { noRefundPolicy } from "../booking/harness-plans";
import { shownCancelBody } from "../booking/harness-cancel-quote";
import { sessionUser } from "../booking/harness-session";
import { addressedOrg } from "./harness-member-charge";

/** A session past the limit: ₹3,000.00, a 10% surcharge and the GST on both the charge and its fee. */
export const EXTRA = 335_400;
/** What the surcharge and its GST add where the booking's own price already pays the session. */
export const ON_TOP = 35_400;
/** One session's price with its GST. */
export const SESSION = 354_000;
export const FUNDED = 5_000_000;

/** The member's booking: `batches` sessions placed one batch after another on a limit of `cap`. */
export async function placed(
  funding: FundingSource = "LICENSE",
  {
    cap = 3,
    batches = [3, 1],
    terms = {},
    pool,
    sessions = 4,
  }: {
    sessions?: number;
    cap?: number;
    batches?: number[];
    terms?: SeatTerms;
    /** A credit pool on these terms in place of a seat. */
    pool?: PoolTerms;
  } = {},
) {
  const sold = await mentorship(sessions * 300_000, 4);
  const charges = { overageBehavior: "CHARGE_ORG", ...terms } as const;
  const member = pool
    ? await poolMember({ overageBehavior: "CHARGE_ORG", ...pool })
    : await seatMember(cap, charges);
  await addressedOrg(member);
  await prisma.orgDomainClaim.create({
    data: {
      organizationId: member.orgId,
      domain: `${randomUUID()}.example.invalid`,
      verificationToken: randomUUID(),
      verifiedAt: new Date(),
    },
  });
  if (pool || funding !== "LICENSE") {
    await prisma.billingAccount.updateMany({
      where: { ownerOrgId: member.orgId },
      data: { fundingSource: funding, walletBalancePaise: null },
    });
  }
  if (funding === "WALLET") await topUp(member, FUNDED);
  await book(member, sold.body);
  let next = 1;
  for (const size of batches) {
    await place(member, sold, next, next + size - 1);
    next += size;
  }
  const { id: parentId } = await prisma.payment.findFirstOrThrow({
    where: { userId: member.userId, parentPaymentId: null },
    select: { id: true },
  });
  return { ...member, sold, parentId };
}
export type Plan = Awaited<ReturnType<typeof placed>>;

/** Money on the wallet, with the top-up journal behind it. */
export async function topUp(
  { orgId }: Pick<Member, "orgId">,
  amountPaise: number,
) {
  const { postLedgerTxn } = await import("../../../lib/payments/ledger/post");
  await prisma.$transaction(async (tx) => {
    await tx.billingAccount.updateMany({
      where: { ownerOrgId: orgId },
      data: { walletBalancePaise: amountPaise },
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `seed-topup:${orgId}`,
      kind: "TOPUP",
      postings: [
        { account: { kind: "CASH" }, direction: "DEBIT", amountPaise },
        {
          account: { kind: "WALLET", organizationId: orgId },
          direction: "CREDIT",
          amountPaise,
        },
      ],
    });
  });
}

/** Other spending takes `amountPaise` off the wallet, with its journal line. */
export async function spend(
  { orgId }: Pick<Member, "orgId">,
  amountPaise: number,
) {
  if (amountPaise === 0) return;
  const { postLedgerTxn } = await import("../../../lib/payments/ledger/post");
  await prisma.$transaction(async (tx) => {
    await tx.billingAccount.updateMany({
      where: { ownerOrgId: orgId },
      data: { walletBalancePaise: { decrement: amountPaise } },
    });
    await postLedgerTxn(tx, {
      idempotencyKey: `seed-spend:${orgId}`,
      kind: "WALLET_ADJUSTMENT",
      postings: [
        {
          account: { kind: "WALLET", organizationId: orgId },
          direction: "DEBIT",
          amountPaise,
        },
        { account: { kind: "PLATFORM_FEE" }, direction: "CREDIT", amountPaise },
      ],
    });
  });
}

export const rowsOf = ({ sold }: Plan) =>
  prisma.appointmentOccurrence.findMany({
    where: { expertProfileId: sold.host.expertProfileId, deletedAt: null },
    orderBy: { ordinal: "asc" },
    select: { id: true, ordinal: true },
  });

/** The expert moves every session: each goes, and one takes its place. */
export async function moveAll(plan: Plan) {
  const rows = await rowsOf(plan);
  await prisma.appointmentOccurrence.deleteMany({
    where: { id: { in: rows.map((r) => r.id) } },
  });
  await place(plan, plan.sold, rows.length + 1, 2 * rows.length);
}

/** The expert adds one more session. */
export const addOne = async (plan: Plan) =>
  place(
    plan,
    plan.sold,
    Math.max(...(await rowsOf(plan)).map((r) => r.ordinal)) + 1,
  );

export const meters = async (plan: Plan) => {
  const { engagementsUsed, overageCount } =
    await prisma.programAssignment.findFirstOrThrow({
      where: ofOrg(plan.orgId),
      select: { engagementsUsed: true, overageCount: true },
    });
  return { used: engagementsUsed, past: overageCount };
};

export const walletOf = async ({ orgId }: Pick<Plan, "orgId">) =>
  Number(
    (
      await prisma.billingAccount.findFirstOrThrow({
        where: { ownerOrgId: orgId },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );

/** What the books say the organisation owes us. */
export const receivable = async ({ orgId }: Pick<Plan, "orgId">) => {
  const entries = await prisma.ledgerEntry.findMany({
    where: { account: { kind: "ORG_RECEIVABLE", organizationId: orgId } },
    select: { direction: true, amountPaise: true },
  });
  return entries.reduce(
    (sum, e) =>
      sum + Number(e.amountPaise) * (e.direction === "DEBIT" ? 1 : -1),
    0,
  );
};

/** The same booking with its first `set` sessions in one plan week, each set through the expert's own scheduling. */
export async function scheduled(
  funding: FundingSource = "LICENSE",
  {
    cap = 4,
    terms,
    pool,
    sessions = 4,
    set = sessions,
  }: {
    cap?: number;
    terms?: SeatTerms;
    pool?: PoolTerms;
    sessions?: number;
    set?: number;
  } = {},
) {
  const plan = await placed(funding, {
    cap,
    batches: [],
    terms,
    pool,
    sessions,
  });
  const { id: eventId, appointment } = await prisma.mentorship.update({
    where: { id: await mentorshipOf(plan) },
    data: { sessionsPerWeek: set, sessionsTotal: sessions },
    select: { id: true, appointment: { select: { id: true } } },
  });
  const live = { ...plan, funding, eventId, appointmentId: appointment!.id };
  await schedule(live);
  expect(await rowsOf(live)).toHaveLength(set);
  return live;
}
export type Live = Awaited<ReturnType<typeof scheduled>>;

export const mentorshipOf = async ({ learnerProfileId }: Plan) =>
  (
    await prisma.mentorship.findFirstOrThrow({
      where: { requestedById: learnerProfileId },
      select: { id: true },
    })
  ).id;

/** The expert sets every session the plan still has room for. */
export const schedule = async ({ eventId }: { eventId: string }) =>
  expect(
    await allocate({ eventType: "mentorship", eventId, mode: "auto" }),
  ).toMatchObject({ success: true });

export const standing = async (plan: Live) =>
  prisma.appointmentOccurrence.findMany({
    where: {
      appointmentId: plan.appointmentId,
      completionStatus: { in: ["SCHEDULED", "COMPLETED"] },
    },
    orderBy: { startsAt: "desc" },
    select: { id: true, startsAt: true },
  });

/** The expert drops a session: the last one, or the one `back` places before it. */
export const drop = async (plan: Live, back = 0) =>
  dropSessionToPlan({
    appointmentId: plan.appointmentId,
    occurrenceId: (await standing(plan))[back].id,
    actorUserId: plan.sold.host.userId,
    expertProfileId: plan.sold.host.expertProfileId,
    acceptsStrike: true,
  });

/** The learner gives the last session back to the plan. */
export const giveBack = async (plan: Live) =>
  returnSessionToPlan({
    appointmentId: plan.appointmentId,
    occurrenceId: (await standing(plan))[0].id,
    actorUserId: plan.userId,
    learnerProfileId: plan.learnerProfileId,
  });

/** The hour of the first session, or of the one at `place`, passed and nobody could say whether it was held. */
export async function parked(
  plan: Live,
  place = -1,
  hoursAgo = 2,
): Promise<string> {
  const { id } = (await standing(plan)).at(place)!;
  const endsAt = new Date(Date.now() - hoursAgo * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id },
    data: {
      startsAt: new Date(endsAt.getTime() - HOUR_MS),
      endsAt,
      completionStatus: "UNVERIFIED",
      outcome: "INCONCLUSIVE",
      outcomeAt: new Date(),
    },
  });
  return id;
}

export const rule = (
  plan: Live,
  occurrenceId: string,
  outcome: "HOST_ABSENT" | "PLATFORM_OUTAGE" | "CUT_SHORT",
) =>
  overturnSessionOutcome({
    occurrenceId,
    outcome,
    actorUserId: plan.sold.host.userId,
  });

/** The organisation's extra charges, in paise. */
export const charges = async (plan: Plan) =>
  (
    await prisma.overageEvent.findMany({
      where: { programAssignment: ofOrg(plan.orgId) },
      select: { marginalPaise: true },
    })
  ).map((e) => Number(e.marginalPaise));

const DAY_MS = 24 * HOUR_MS;

/** The first `count` sessions took place, on earlier days. */
export async function held(plan: Live, count: number) {
  const rows = (await standing(plan)).reverse().slice(0, count);
  for (const [i, { id }] of rows.entries()) {
    const endsAt = new Date(Date.now() - (count + 3 - i) * DAY_MS);
    await prisma.appointmentOccurrence.update({
      where: { id },
      data: {
        startsAt: new Date(endsAt.getTime() - HOUR_MS),
        endsAt,
        completionStatus: "COMPLETED",
        outcome: "HELD",
        outcomeAt: endsAt,
        completedAt: endsAt,
      },
    });
  }
}

/** The learner or the expert cancels the plan on its page, and the refund it owes goes out. */
export async function cancelPlan(plan: Live, by: "learner" | "expert") {
  const { host } = plan.sold;
  sessionUser.current =
    by === "learner"
      ? {
          id: plan.userId,
          role: "USER",
          learnerProfileId: plan.learnerProfileId,
          expertProfileId: null,
        }
      : {
          id: host.userId,
          role: "USER",
          learnerProfileId: null,
          expertProfileId: host.expertProfileId,
        };
  const res = await cancelRoute(
    new NextRequest(
      `http://localhost/api/appointments/${plan.appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({
          reason: by === "learner" ? "SCHEDULE_CONFLICT" : "EXPERT_UNAVAILABLE",
          ...(await shownCancelBody(plan.appointmentId)),
        }),
      },
    ),
    { params: Promise.resolve({ appointmentId: plan.appointmentId }) },
  );
  expect(res.status).toBe(200);
  await sweepOwed(plan.parentId);
}

/** The plan's last day passes, and the daily job closes it. */
export async function endPlan(plan: Live) {
  await prisma.mentorship.updateMany({
    where: { id: plan.eventId, status: "APPROVED" },
    data: { planEndsAt: new Date(Date.now() - 2 * DAY_MS) },
  });
  await settleCancelledSessions();
  await sweepOwed(plan.parentId);
}

/** The plan was sold on terms that refund nothing at any notice. */
export const noRefundTerms = (plan: Live) => noRefundPolicy(plan.appointmentId);

/** Our team refunds one session of the running plan by count, at the price its page shows, and takes it off the plan. */
export async function takeOffPlan({ parentId }: Pick<Live, "parentId">) {
  const share = await prisma.$transaction(async (tx) => {
    const basis = await planRefundBasis(tx, parentId);
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: parentId },
      select: { id: true, amountPaise: true, organizationId: true },
    });
    const [priced] = await sessionCountShares(tx, payment, basis!);
    expect(await removePlanSessions(tx, parentId, 1)).toMatchObject({
      ok: true,
    });
    return priced;
  });
  await refundBookingPayment({
    paymentId: parentId,
    amountPaise: share.paise,
    dedupeKey: `case-recommendation:${randomUUID()}`,
    reason: "one session taken off the plan",
  });
  return share;
}

/** What the organisation still bears of the plan: owed in the books, or gone from its wallet. */
export const bears = async (plan: Live) =>
  plan.funding === "WALLET"
    ? FUNDED - (await walletOf(plan))
    : receivable(plan);

/** What it bears once `sessions` were held, `extra` of them past the limit: a licence pays only for those. */
export const priceOf = (
  { funding }: Pick<Live, "funding">,
  sessions: number,
  extra = 0,
) =>
  funding === "LICENSE" ? extra * EXTRA : sessions * SESSION + extra * ON_TOP;
