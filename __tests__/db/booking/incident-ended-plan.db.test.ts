/** A paid session an incident takes from a plan that can no longer be extended is refunded its share exactly once, on real Postgres. */
import "./harness-cancel-route";
import "./harness-incident-walk";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { withAppointmentLock } from "../../../utils/appointmentlock";
import { incidentRefundKey } from "../../../lib/booking/incident-keys";
import { settleCancelledSessions } from "../../../scripts/appointments/settle-cancelled-sessions";
import { settlePlatformIncidentForOne } from "../../../scripts/appointments/settle-platform-incidents";
import { gate, HOUR_MS } from "./harness";
import { learnerCancels } from "./harness-class-series";
import { refundDoor } from "./harness-edges";
import { declareOver, incidentOver } from "./harness-incident";
import { watchLockRefusals } from "./harness-lock-refusals";
import {
  payInCredit,
  seedLivePlan,
  type LivePlan,
} from "./harness-plan-sessions";
import { noRefundPolicy } from "./harness-plans";
import { refundedPaise, refundOnRowsEachTest } from "./harness-refunds";
import { trancheLockOrder } from "./harness-statements";

refundOnRowsEachTest();

const DAY_MS = 24 * HOUR_MS;
const SHARE = 150_000;
const PAST = () => new Date(Date.now() - HOUR_MS);
const AHEAD = () => new Date(Date.now() + 7 * DAY_MS);

/** The plan's payment as its learner's organisation's wallet makes it. */
async function payFromWallet(plan: LivePlan) {
  const org = await prisma.organization.create({
    data: { name: "Acme", slug: `db-tier-${randomUUID()}`, status: "ACTIVE" },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: "billing@acme.test",
      fundingSource: "WALLET",
      walletBalancePaise: BigInt(0),
    },
  });
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: {
      paymentMethod: "NONE",
      paymentIntent: `org_wallet_dbtier_${randomUUID()}`,
      organizationId: org.id,
      billingAccountId: account.id,
      legs: {
        deleteMany: {},
        create: [{ source: "WALLET", amountPaise: BigInt(600_000) }],
      },
    },
  });
  return account.id;
}

const seeded: string[] = [];

/** The tier shares one database, so no ended plan of this suite is left for another suite's settlement run. */
afterAll(async () => {
  await prisma.mentorship.updateMany({
    where: { id: { in: seeded } },
    data: { status: "COMPLETED" },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointment: { mentorshipId: { in: seeded } } },
    data: { seatsSettledAt: new Date() },
  });
});

/** The plan with both placed sessions held and two never placed; the first session is the incident's. */
async function seedPlan(planEndsAt: Date) {
  // A random hour months back, so no other suite's incident or session overlaps it.
  const hit = new Date(
    Date.now() -
      Math.floor((40 + Math.random() * 300) * 24) * HOUR_MS -
      Math.floor(Math.random() * 3_000_000),
  );
  const plan = await seedLivePlan([hit, new Date(hit.getTime() + 7 * DAY_MS)]);
  seeded.push(plan.mentorshipId);
  await prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { sessionsTotal: 4, planEndsAt },
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: plan.appointmentId },
    data: { completionStatus: "COMPLETED", completedAt: hit },
  });
  await prisma.payment.update({
    where: { id: plan.paymentId },
    data: { createdAt: new Date(hit.getTime() - 30 * DAY_MS) },
  });
  await prisma.appointmentParticipant.updateMany({
    where: { appointmentId: plan.appointmentId, role: "LEARNER" },
    data: { paymentId: plan.paymentId },
  });
  return { ...plan, hit, occurrenceId: plan.occurrenceIds[0] };
}
type SeededPlan = Awaited<ReturnType<typeof seedPlan>>;

const endPlan = (plan: SeededPlan) =>
  prisma.mentorship.update({
    where: { id: plan.mentorshipId },
    data: { planEndsAt: PAST() },
  });

/** The plan voided while live, its extension recorded and not applied yet. */
async function voidedLivePlan() {
  const plan = await seedPlan(AHEAD());
  const incidentId = await declareOver(plan.hit, plan.host.userId);
  expect(await remedyOf(plan)).toMatchObject({
    kind: "MENTORSHIP_EXTEND",
    done: false,
  });
  return { plan, incidentId };
}

/** The session's one remedy, and what the payment still owes. */
async function remedyOf(plan: SeededPlan) {
  const rows = await prisma.incidentRemedy.findMany({
    where: { occurrenceId: plan.occurrenceId },
    select: { kind: true, doneAt: true, attempts: true, paymentId: true },
  });
  expect(rows).toHaveLength(1);
  const { refundOwedKey, refundOwedPaise } =
    await prisma.payment.findUniqueOrThrow({
      where: { id: plan.paymentId },
      select: { refundOwedKey: true, refundOwedPaise: true },
    });
  return {
    kind: rows[0].kind,
    done: rows[0].doneAt !== null,
    attempts: rows[0].attempts,
    paymentId: rows[0].paymentId,
    owed: refundOwedKey && { key: refundOwedKey, paise: refundOwedPaise },
  };
}

const isSettled = async (incidentId: string) =>
  (
    await prisma.platformIncident.findUniqueOrThrow({
      where: { id: incidentId },
      select: { settledAt: true },
    })
  ).settledAt !== null;

const planEnd = async (plan: SeededPlan) =>
  (
    await prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { planEndsAt: true },
    })
  ).planEndsAt;

/** The next refunds of this payment fail before they reach the gateway. */
function failRefundsOf(paymentId: string, times: number) {
  const real = refundDoor.refundBookingPayment.getMockImplementation();
  let left = times;
  refundDoor.refundBookingPayment.mockImplementation(
    async (args: { paymentId: string }) => {
      if (args.paymentId === paymentId && left > 0) {
        left -= 1;
        throw new Error("gateway unavailable");
      }
      return real?.(args);
    },
  );
}

const REFUNDED = { kind: "REFUND_NOW", done: true, owed: null };

it.each(["held", "already voided for another reason"])(
  "a session %s on an approved plan past its end is refunded its share once, and the plan end pays only the rest",
  async (state) => {
    const plan = await seedPlan(PAST());
    if (state !== "held") {
      await prisma.appointmentOccurrence.update({
        where: { id: plan.occurrenceId },
        data: {
          completionStatus: "VOIDED",
          outcome: "CUT_SHORT",
          voidedAt: plan.hit,
        },
      });
    }

    const incidentId = await declareOver(plan.hit, plan.host.userId);
    expect(await remedyOf(plan)).toMatchObject({
      kind: "REFUND_NOW",
      paymentId: plan.paymentId,
      owed: {
        key: incidentRefundKey(
          incidentId,
          plan.occurrenceId,
          plan.learner.userId,
        ),
        paise: SHARE,
      },
    });

    await settlePlatformIncidentForOne(incidentId);
    await settlePlatformIncidentForOne(incidentId);
    expect(await remedyOf(plan)).toMatchObject(REFUNDED);
    expect(await isSettled(incidentId)).toBe(true);
    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);

    // Two sessions were never placed; the third is the one already refunded.
    await settleCancelledSessions();
    expect(await refundedPaise(plan.paymentId)).toBe(3 * SHARE);
  },
);

it("an organisation-wallet plan past its end gets the session's share back in the wallet, through the real refund door, and the learner keeps the seat", async () => {
  const plan = await seedPlan(PAST());
  const billingAccountId = await payFromWallet(plan);
  const writer = jest.requireActual<
    typeof import("../../../lib/payments/operations/booking-refund")
  >("../../../lib/payments/operations/booking-refund");
  refundDoor.refundBookingPayment.mockImplementation(
    writer.refundBookingPayment,
  );

  const incidentId = await declareOver(plan.hit, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);
  await settlePlatformIncidentForOne(incidentId);

  expect(await remedyOf(plan)).toMatchObject(REFUNDED);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  const { walletBalancePaise } = await prisma.billingAccount.findUniqueOrThrow({
    where: { id: billingAccountId },
    select: { walletBalancePaise: true },
  });
  expect(Number(walletBalancePaise)).toBe(SHARE);
  const { status } = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: plan.appointmentId, role: "LEARNER" },
    select: { status: true },
  });
  expect(status).toBe("CONFIRMED");
});

it("a referral-credit plan past its end has the session voided with no cash, and its plan end queues the credit's return", async () => {
  const plan = await seedPlan(PAST());
  await payInCredit(plan);

  const incidentId = await declareOver(plan.hit, plan.host.userId);
  await settlePlatformIncidentForOne(incidentId);

  expect(await remedyOf(plan)).toMatchObject({ done: true, owed: null });
  expect(await isSettled(incidentId)).toBe(true);
  await settleCancelledSessions();
  const queued = await prisma.systemEvent.findFirstOrThrow({
    where: { correlationId: `partial-credit:${plan.paymentId}` },
    select: { context: true },
  });
  expect(queued.context).toMatchObject({ sessionsUnused: 3 });
  expect(refundDoor.refundBookingPayment).not.toHaveBeenCalledWith(
    expect.objectContaining({ paymentId: plan.paymentId }),
  );
});

it("a plan that expires after its session was voided is owed the cash instead of the extension, once, across a crash between the two commits", async () => {
  const { plan, incidentId } = await voidedLivePlan();
  await endPlan(plan);
  const endedAt = await planEnd(plan);
  // The first run commits the cash remedy; its refund never goes out.
  failRefundsOf(plan.paymentId, 1);
  await settlePlatformIncidentForOne(incidentId);
  expect(await remedyOf(plan)).toMatchObject({
    kind: "REFUND_NOW",
    done: false,
    paymentId: plan.paymentId,
    owed: { paise: SHARE },
  });
  expect(await isSettled(incidentId)).toBe(false);

  await settlePlatformIncidentForOne(incidentId);
  await settlePlatformIncidentForOne(incidentId);

  expect(await remedyOf(plan)).toMatchObject(REFUNDED);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  expect(await isSettled(incidentId)).toBe(true);
  expect(await planEnd(plan)).toEqual(endedAt);
});

it("a plan cancelled after its session was voided is not refunded for it again: the cancel already priced it", async () => {
  const { plan, incidentId } = await voidedLivePlan();
  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );
  const byCancel = await refundedPaise(plan.paymentId);
  expect(byCancel).toBe(3 * SHARE);

  await settlePlatformIncidentForOne(incidentId);

  expect(await remedyOf(plan)).toMatchObject({ done: true, owed: null });
  expect(await refundedPaise(plan.paymentId)).toBe(byCancel);
  expect(await isSettled(incidentId)).toBe(true);
});

it.each(["before", "after"])(
  "a learner who cancels a plan sold with no refund gets its terms for the outage's session, the worker running %s the cancel",
  async (order) => {
    const { plan, incidentId } = await voidedLivePlan();
    await noRefundPolicy(plan.appointmentId);
    const steps = [
      () => settlePlatformIncidentForOne(incidentId),
      () => learnerCancels(plan.learner, plan.appointmentId),
    ];
    for (const step of order === "before" ? steps : steps.reverse()) {
      await step();
    }

    const { status } = await prisma.mentorship.findUniqueOrThrow({
      where: { id: plan.mentorshipId },
      select: { status: true },
    });
    expect(status).toBe("CANCELLED");
    expect(await remedyOf(plan)).toMatchObject({ done: true, owed: null });
    expect(await refundedPaise(plan.paymentId)).toBe(0);
  },
);

it("an extension recorded on a plan already cancelled counting the session as held becomes the session's cash", async () => {
  const plan = await seedPlan(AHEAD());
  expect((await learnerCancels(plan.learner, plan.appointmentId)).status).toBe(
    200,
  );
  const byCancel = await refundedPaise(plan.paymentId);
  expect(byCancel).toBe(2 * SHARE);
  const { id: incidentId } = await incidentOver(plan.hit, plan.host.userId);
  await prisma.appointmentOccurrence.update({
    where: { id: plan.occurrenceId },
    data: {
      completionStatus: "VOIDED",
      voidedAt: new Date(),
      outcome: "PLATFORM_OUTAGE",
    },
  });
  await prisma.incidentRemedy.create({
    data: {
      incidentId,
      occurrenceId: plan.occurrenceId,
      userId: plan.learner.userId,
      paymentId: plan.paymentId,
      kind: "MENTORSHIP_EXTEND",
      dueAt: new Date(),
    },
  });

  await settlePlatformIncidentForOne(incidentId);

  expect(await remedyOf(plan)).toMatchObject(REFUNDED);
  expect(await refundedPaise(plan.paymentId)).toBe(byCancel + SHARE);
});

it("an extension refused while another door's refund is owed on the payment waits without spending attempts, and the incident stays open until the session is paid", async () => {
  const { plan, incidentId } = await voidedLivePlan();
  await endPlan(plan);
  const owedElsewhere = (key: string | null) =>
    prisma.payment.update({
      where: { id: plan.paymentId },
      data: {
        refundOwedKey: key,
        refundOwedPaise: key ? BigInt(1_000) : null,
        refundOwedAt: key ? new Date() : null,
      },
    });
  await owedElsewhere(`case:${randomUUID()}`);
  for (let run = 0; run < 4; run++) {
    await settlePlatformIncidentForOne(incidentId);
  }
  expect(await remedyOf(plan)).toMatchObject({
    kind: "MENTORSHIP_EXTEND",
    done: false,
    attempts: 0,
  });
  expect(await isSettled(incidentId)).toBe(false);

  await owedElsewhere(null);
  await settlePlatformIncidentForOne(incidentId);
  expect(await remedyOf(plan)).toMatchObject(REFUNDED);
  expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
});

it("the worker waits for the booking's lock and applies nothing to a session un-voided while it waited", async () => {
  const { plan, incidentId } = await voidedLivePlan();
  const endsAt = await planEnd(plan);
  const held = gate();
  const refusals = watchLockRefusals(plan.appointmentId);
  const holder = withAppointmentLock(plan.appointmentId, async () => {
    await held.park();
    await prisma.appointmentOccurrence.update({
      where: { id: plan.occurrenceId },
      data: { completionStatus: "COMPLETED", outcome: "HELD", voidedAt: null },
    });
  });
  await held.arrived;
  const run = settlePlatformIncidentForOne(incidentId);
  const waited = await refusals.until(5_000).then(
    () => true,
    () => false,
  );
  held.open();
  refusals.restore();
  await Promise.all([holder, run]);

  expect(waited).toBe(true);
  expect(await planEnd(plan)).toEqual(endsAt);
  await settlePlatformIncidentForOne(incidentId);
  expect(await remedyOf(plan)).toMatchObject({
    kind: "MENTORSHIP_EXTEND",
    done: true,
  });
  expect(await planEnd(plan)).toEqual(endsAt);
});

it.each(["extends", "refunds"])(
  "the worker that %s a plan takes the plan's tranche lock once, before any row lock or write",
  async (remedy) => {
    const { plan, incidentId } = await voidedLivePlan();
    if (remedy === "refunds") await endPlan(plan);

    expect(
      await trancheLockOrder(() => settlePlatformIncidentForOne(incidentId)),
    ).toEqual([{ taken: 1, beforeRows: true }]);
  },
);

describe("a remedy that gave up", () => {
  /** The session's refund failed at every attempt and the incident settled without it. */
  async function givenUp() {
    const plan = await seedPlan(PAST());
    const incidentId = await declareOver(plan.hit, plan.host.userId);
    failRefundsOf(plan.paymentId, 3);
    for (let run = 0; run < 4; run++) {
      await settlePlatformIncidentForOne(incidentId);
    }
    expect(await remedyOf(plan)).toMatchObject({ done: false, attempts: 3 });
    expect(await isSettled(incidentId)).toBe(true);
    expect(await refundedPaise(plan.paymentId)).toBe(0);
    return { plan, incidentId };
  }

  it("is paid once by the operator's Settle now, and by no other run", async () => {
    const { plan, incidentId } = await givenUp();
    // The learner's own door and the hourly run leave it alone.
    await settlePlatformIncidentForOne(incidentId);
    expect(await refundedPaise(plan.paymentId)).toBe(0);

    await settlePlatformIncidentForOne(incidentId, { replayCapped: true });
    await settlePlatformIncidentForOne(incidentId, { replayCapped: true });

    expect(await remedyOf(plan)).toMatchObject(REFUNDED);
    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  });

  it("already refunded by hand moves no more money, never the plan's whole balance", async () => {
    const { plan, incidentId } = await givenUp();
    await prisma.refund.create({
      data: {
        paymentId: plan.paymentId,
        amountPaise: BigInt(SHARE),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });
    await prisma.payment.update({
      where: { id: plan.paymentId },
      data: {
        refundOwedKey: null,
        refundOwedPaise: null,
        refundOwedReason: null,
        refundOwedAt: null,
        refundOwedAttempts: 0,
        refundOwedNextAt: null,
      },
    });

    await settlePlatformIncidentForOne(incidentId, { replayCapped: true });

    expect(await remedyOf(plan)).toMatchObject(REFUNDED);
    expect(await refundedPaise(plan.paymentId)).toBe(SHARE);
  });
});
