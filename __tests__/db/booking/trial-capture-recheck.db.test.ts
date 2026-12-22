/**
 * A paid trial's capture against real Postgres: the held time is re-checked for
 * both parties before the trial is booked. A trial whose time went to someone
 * else ends CANCELLED with its time and seats released, owes its refund once,
 * and is never confirmed by a later sweep. An unpaid trial frees its time at
 * its pay deadline, before any sweep.
 */
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  seedConsultee,
  seedDualRole,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import { publishEveryHour, seedBuyer, seedPaidTrialHold } from "./harness-host";
import { seedWebinar } from "./harness-seats";
import {
  bookTrialInTx,
  TrialTimeRefusedError,
} from "../../../lib/trials/book-trial";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/stream/access-revocation", () =>
  jest.requireActual("./harness-edges").chatRevocationMock(),
);
jest.mock("../../../lib/cron/with-cron-lock", () =>
  jest.requireActual("./harness-edges").cronLockPassThroughMock(),
);
// The gateway refund never settles here: the money stays owed, marked on its payment.
const refundPayment = jest.fn(async (..._a: unknown[]) => {
  throw new Error("gateway timeout");
});
jest.mock("../../../lib/payments/operations/refund", () => {
  const door = (...a: unknown[]) => refundPayment(...a);
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "__esModule") return true;
        if (prop === "refundPayment") return door;
        return jest.requireActual("../../../lib/payments/operations/refund")[
          prop
        ];
      },
    },
  );
});

import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { reconcileOrphanedConfirmations } from "../../../scripts/payments/reconcile-orphaned-confirmations";

type Held = Awaited<ReturnType<typeof seedPaidTrialHold>>;

async function seedTrialHold(host: SeededHost, expiresAt?: Date) {
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Trial capture plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(20_000),
    },
  });
  return seedPaidTrialHold(
    host,
    plan.id,
    expiresAt ?? new Date(Date.now() + HOUR_MS),
  );
}

const windowOf = (held: Held) => ({
  startsAt: held.startsAt,
  endsAt: new Date(held.startsAt.getTime() + HOUR_MS),
});

const capture = (held: Held) =>
  handlePaymentSuccess(
    held.payment.paymentIntent,
    { appointmentType: "TRIAL", userId: held.buyer.userId },
    20_000,
  );

const readTrial = (held: Held) =>
  prisma.trial.findUniqueOrThrow({
    where: { id: held.trial.id },
    include: {
      appointment: {
        include: { occurrences: true, participants: true, payments: true },
      },
    },
  });

/** The trial ended in the capture's commit and nothing was sold. */
async function expectCancelledAndOwed(held: Held) {
  const trial = await readTrial(held);
  expect(trial).toMatchObject({
    status: "CANCELLED",
    paymentId: null,
    pendingPaymentUrl: null,
    paymentDueAt: null,
  });
  expect(trial.appointment?.deletedAt).not.toBeNull();
  expect(
    trial.appointment?.occurrences.every(
      (o) => o.deletedAt !== null && o.completionStatus === "CANCELLED",
    ),
  ).toBe(true);
  expect(
    trial.appointment?.participants.every((p) => p.status === "CANCELLED"),
  ).toBe(true);
  expect(trial.appointment?.payments).toEqual([
    expect.objectContaining({
      paymentStatus: "SUCCEEDED",
      description: expect.stringMatching(/^Auto-refund pending: double-book/),
    }),
  ]);
  expect(
    await prisma.expertEarnings.count({
      where: { paymentId: held.payment.id },
    }),
  ).toBe(0);
  // Its history never says it was scheduled.
  const history = await prisma.bookingStatusHistory.findMany({
    where: { entity: "TRIAL", entityId: held.trial.id },
    select: { toStatus: true },
    orderBy: { createdAt: "asc" },
  });
  expect(history.map((h) => h.toStatus)).toEqual([
    "AWAITING_PAYMENT",
    "CANCELLED",
  ]);
}

/** The pay window closes with nothing paid and no sweep run. */
async function lapse(held: Held) {
  const past = new Date(Date.now() - 60_000);
  await prisma.trial.update({
    where: { id: held.trial.id },
    data: { paymentDueAt: past },
  });
  await prisma.payment.update({
    where: { id: held.payment.id },
    data: { expiresAt: past },
  });
}

/** Another buyer picks the held trial's own time. */
async function pickSameTime(host: SeededHost, held: Held) {
  const buyer = await seedBuyer();
  const { mentorshipPlanId } = await prisma.trial.findUniqueOrThrow({
    where: { id: held.trial.id },
    select: { mentorshipPlanId: true },
  });
  return prisma.$transaction((tx) =>
    bookTrialInTx(tx, {
      learnerProfileId: buyer.learnerProfileId,
      expertProfileId: host.expertProfileId,
      mentorshipPlanId,
      organizationId: null,
      consulteeUserId: buyer.userId,
      consultantUserId: host.userId,
      paid: true,
      agreedPricePaise: 20_000,
      startsAt: held.startsAt,
      endsAt: new Date(held.startsAt.getTime() + HOUR_MS / 2),
    }),
  );
}

beforeEach(() => refundPayment.mockClear());

describe("a paid trial's capture re-checks its time", () => {
  it("refuses a learner who already has a confirmed session with another expert", async () => {
    const held = await seedTrialHold(await seedHost());
    await seedOneToOne(
      "consultation",
      await seedHost(),
      held.buyer,
      windowOf(held),
      { status: "APPROVED", isTentative: false },
    );

    await capture(held);

    await expectCancelledAndOwed(held);
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });

  it("refuses an expert who is confirmed elsewhere as a client, and no sweep books it later", async () => {
    const expert = await seedDualRole();
    const held = await seedTrialHold(expert);
    await seedOneToOne(
      "consultation",
      await seedHost(),
      expert,
      windowOf(held),
      { status: "APPROVED", isTentative: false },
    );

    await capture(held);
    await expectCancelledAndOwed(held);
    expect(refundPayment).toHaveBeenCalledTimes(1);

    // Past the grace, the re-drive still leaves the owed refund alone.
    await reconcileOrphanedConfirmations({ graceMinutes: -1 });
    expect((await readTrial(held)).status).toBe("CANCELLED");
  });

  it("refuses an expert who is confirmed elsewhere as a co-host", async () => {
    const expert = await seedHost();
    const held = await seedTrialHold(expert);
    const webinar = await seedWebinar({
      capacity: 20,
      startsAt: held.startsAt,
    });
    const invite = await prisma.collaborator.create({
      data: {
        webinarPlanId: webinar.planId,
        expertProfileId: expert.expertProfileId,
        collaboratorType: "WEBINAR",
        role: "CO_HOST",
        tier: "PRESENTER",
        revenueShareBps: 1_000,
      },
    });
    await prisma.collaborator.update({
      where: { id: invite.id },
      data: { status: "ACCEPTED" },
    });

    await capture(held);

    await expectCancelledAndOwed(held);
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });

  it("books a trial whose time is still its own", async () => {
    const expert = await seedHost();
    const held = await seedTrialHold(expert);
    // The expert's session right after the trial touches it and does not overlap.
    await seedOneToOne(
      "consultation",
      expert,
      await seedConsultee(),
      {
        startsAt: new Date(held.startsAt.getTime() + HOUR_MS / 2),
        endsAt: new Date(held.startsAt.getTime() + 1.5 * HOUR_MS),
      },
      { status: "APPROVED", isTentative: false },
    );

    expect(await capture(held)).toBe("confirmed");

    const trial = await readTrial(held);
    expect(trial).toMatchObject({
      status: "SCHEDULED",
      paymentId: held.payment.id,
    });
    expect(trial.appointment?.occurrences).toEqual([
      expect.objectContaining({ isTentative: false }),
    ]);
    expect(refundPayment).not.toHaveBeenCalled();
  });
});

describe("an unpaid trial past its pay deadline", () => {
  it("frees its time for a new buyer, who keeps it when the late payment lands", async () => {
    const host = await seedHost();
    const held = await seedTrialHold(host);
    await lapse(held);

    const next = await pickSameTime(host, held);
    expect(next.status).toBe("AWAITING_PAYMENT");

    await capture(held);

    await expectCancelledAndOwed(held);
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect(
      await prisma.trial.findUniqueOrThrow({
        where: { id: next.id },
        select: {
          status: true,
          appointment: {
            select: { occurrences: { select: { deletedAt: true } } },
          },
        },
      }),
    ).toEqual({
      status: "AWAITING_PAYMENT",
      appointment: { occurrences: [{ deletedAt: null }] },
    });
  });

  it("still books when the late payment lands and nobody took the time", async () => {
    const held = await seedTrialHold(await seedHost());
    await lapse(held);

    expect(await capture(held)).toBe("confirmed");

    expect((await readTrial(held)).status).toBe("SCHEDULED");
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("holds its time while it carries no deadline", async () => {
    const host = await seedHost();
    const held = await seedTrialHold(host);
    await prisma.trial.update({
      where: { id: held.trial.id },
      data: { paymentDueAt: null },
    });

    const refused = await pickSameTime(host, held).catch((e: unknown) => e);

    expect(refused).toBeInstanceOf(TrialTimeRefusedError);
    expect((refused as TrialTimeRefusedError).code).toBe("SLOT_TAKEN");
  });
});
