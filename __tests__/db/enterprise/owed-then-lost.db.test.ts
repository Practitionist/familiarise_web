/** @vitest-environment node */
/** A refund is owed, then the bank takes a part of the same payment back: what it gave comes off what we owe, on every booking. */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  cancelAs,
  CHARGE,
  KINDS,
  learnerOf,
  moveFirst,
  PAY,
  stateOf,
} from "./harness-member-paid";
import { cancelPlan, EXTRA, held, standing } from "./harness-extra-session";
import { allFindingsOf } from "./harness-member-charge";
import { disputed, payOf } from "./harness-member-dispute";
import { booked, planOf, STATES } from "./harness-member-plan";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../../lib/payments/payouts";
import {
  REFUNDABLE_BALANCE_SELECT,
  refundableBalancePaise,
} from "../../../lib/payments/refundable-balance";
import prisma from "../../../lib/prisma";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import {
  futureAt,
  HOUR_MS,
  seedHost,
  seedLearner,
  seedOneToOne,
  seedPaidMentorship,
} from "../booking/harness";
import { sweepOwed } from "../booking/harness-ban";

runAsRegisteredPlatform();

const DAY_MS = 24 * HOUR_MS;

/** The booking's payment as its capture leaves it: a charge the bank can dispute, and the expert's pay. */
async function captured(
  appointmentId: string,
  type: "CONSULTATION" | "MENTORSHIP",
) {
  const { id, createdAt } = await prisma.payment.findFirstOrThrow({
    where: { appointmentId },
    select: { id: true, createdAt: true },
  });
  await prisma.payment.update({
    where: { id },
    data: { gatewayPaymentId: `pay_dbtier_${randomUUID()}` },
  });
  const sale = (await resolvePaymentForEarnings({ id }, type))!;
  await createEarningsFromPayment({
    payment: sale.paymentForEarnings,
    appointmentType: sale.earningsAppointmentType,
    teamAt: createdAt,
  });
  return { parentId: id };
}

/** A learner's own purchase of a single ₹1,000 session. */
async function singleSession() {
  const startsAt = futureAt(6, 10);
  const { appointmentId, consultationId } = await seedOneToOne(
    "consultation",
    await seedHost(),
    await seedLearner(),
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED",
      isTentative: false,
      completionStatus: "SCHEDULED",
      participantStatus: "CONFIRMED",
      payment: { status: "SUCCEEDED", amount: 100_000 },
    },
  );
  const close = () =>
    prisma.consultation.update({
      where: { id: consultationId! },
      data: { status: "CANCELLED" },
    });
  return { ...(await captured(appointmentId, "CONSULTATION")), close };
}

/** A learner's own purchase of a mentorship of 4 sessions of ₹1,000, none placed. */
async function mentorship() {
  const plan = await seedPaidMentorship(
    await seedHost(),
    await seedLearner(),
    futureAt(-7, 9),
    { totalSessions: 4 },
  );
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { status: "APPROVED" },
  });
  const close = () =>
    prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { status: "CANCELLED" },
    });
  const end = async () => {
    await prisma.mentorship.update({
      where: { id: plan.mentorshipId },
      data: { planEndsAt: new Date(Date.now() - 2 * DAY_MS) },
    });
    await settleCancelledSessions();
  };
  return { ...(await captured(plan.appointmentId, "MENTORSHIP")), close, end };
}

/** A refund a door owed and has not sent: its key, and how much. */
const owe = (paymentId: string, key: string, amountPaise: number) =>
  prisma.payment.update({
    where: { id: paymentId },
    data: {
      refundOwedKey: key,
      refundOwedPaise: amountPaise,
      refundOwedReason: "cancelled late",
      refundOwedAt: new Date(),
    },
  });

/** All that went back to the learner once every refund is sent, by us or by the bank. */
async function backOn(paymentId: string) {
  await sweepOwed(paymentId);
  const { amountPaise, ...rows } = await prisma.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { amountPaise: true, ...REFUNDABLE_BALANCE_SELECT },
  });
  return amountPaise - refundableBalancePaise(amountPaise, rows);
}

describe("cancelled late, the refund not sent yet, then the bank takes as much", () => {
  it("a single session a learner bought: half went back once, and the expert keeps the other half", async () => {
    const c = await singleSession();
    await c.close();
    await owe(c.parentId, `cancel:${c.parentId}:pay:${c.parentId}`, 50_000);
    await (await disputed(c.parentId, 50_000)).lose();
    expect(await backOn(c.parentId)).toBe(50_000);
    expect(await payOf(c)).toMatchObject({ left: PAY / 2 });
  });

  it("the bank takes less than we owe: we send the rest", async () => {
    const c = await singleSession();
    await c.close();
    await owe(c.parentId, `cancel:${c.parentId}:pay:${c.parentId}`, 50_000);
    await (await disputed(c.parentId, 20_000)).lose();
    expect(await backOn(c.parentId)).toBe(50_000);
    expect(await payOf(c)).toMatchObject({ left: PAY / 2 });
  });

  it("a mentorship a learner bought: two of four sessions went back once", async () => {
    const c = await mentorship();
    await c.close();
    await owe(c.parentId, `cancel:${c.parentId}:pay:${c.parentId}`, 200_000);
    await (await disputed(c.parentId, 200_000)).lose();
    expect(await backOn(c.parentId)).toBe(200_000);
    expect(await payOf(c)).toMatchObject({ left: 2 * PAY });
    // No refund went out, and the pay the expert keeps still gets its date.
    expect(
      await prisma.expertEarnings.count({
        where: {
          paymentId: c.parentId,
          status: "PENDING",
          holdUntilAt: null,
        },
      }),
    ).toBe(0);
  });

  it("a single session its member paid past the sponsor's limit: the same", async () => {
    const c = await KINDS.consultation(true);
    const dispute = await disputed(c.sideId, CHARGE / 2);
    await moveFirst(c, 10);
    await cancelAs(c, learnerOf(c));
    await dispute.lose();
    expect(await stateOf(c)).toMatchObject({
      memberBack: CHARGE / 2,
      pay: PAY / 2,
      findings: [],
    });
  });
});

it("a mentorship cancelled 10 hours before a session its member paid past the limit: half of it goes back once", async () => {
  const c = await booked("INVOICE");
  await STATES.paid(c);
  const plan = planOf(c);
  await held(plan, 3);
  const [last] = await standing(plan);
  const startsAt = new Date(Date.now() + 10 * HOUR_MS);
  await prisma.appointmentOccurrence.update({
    where: { id: last.id },
    data: { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
  });
  const dispute = await disputed(c.sideId, EXTRA / 2);
  await cancelPlan(plan, "learner");
  await dispute.lose();
  expect(await backOn(c.sideId)).toBe(EXTRA / 2);
  // Three sessions held, and half of the fourth, at ₹2,400 each.
  expect(await payOf(c)).toMatchObject({ left: 3.5 * 240_000 });
  expect(await allFindingsOf(c)).toEqual([]);
});

it("a running mentorship: a lost session's refund comes off by the bank's, and the plan's end sends the rest once", async () => {
  const c = await mentorship();
  await owe(c.parentId, `occ:${randomUUID()}:pay:${c.parentId}`, 100_000);
  await (await disputed(c.parentId, 100_000)).lose();
  expect(await backOn(c.parentId)).toBe(100_000);
  await c.end();
  expect(await backOn(c.parentId)).toBe(400_000);
  expect(await payOf(c)).toMatchObject({ left: 0 });
});

it("an incident's refund is its own debt: the bank's return takes nothing off it", async () => {
  const c = await singleSession();
  await owe(
    c.parentId,
    incidentRefundKey(randomUUID(), randomUUID(), randomUUID()),
    50_000,
  );
  await (await disputed(c.parentId, 50_000)).lose();
  expect(await backOn(c.parentId)).toBe(100_000);
});
