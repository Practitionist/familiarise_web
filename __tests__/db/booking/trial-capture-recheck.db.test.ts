/**
 * A paid trial's capture against real Postgres: the held time is re-checked for
 * both parties before the trial is booked. A trial whose time went to someone
 * else ends CANCELLED with its time and seats released, owes its refund once,
 * and is never confirmed by a later sweep. An unpaid trial frees its time at
 * its pay deadline, before any sweep.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  seedLearner,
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

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).orderGatewayMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).noFlushMock(),
);
vi.mock("../../../lib/email", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).chatRevocationMock(),
);
vi.mock("../../../lib/cron/with-cron-lock", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).cronLockPassThroughMock(),
);
// The gateway refund never settles here: the money stays owed, marked on its payment.
const refundPayment = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => {
    throw new Error("gateway timeout");
  }),
);
vi.mock("../../../lib/payments/operations/refund", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/operations/refund")
  >("../../../lib/payments/operations/refund")),
  refundPayment: (...a: unknown[]) => refundPayment(...a),
}));

import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import {
  reconcileOrphanedConfirmations,
  reconcileOrphanedPayments,
} from "../../../scripts/payments/reconcile-orphaned-confirmations";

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
async function expectCancelledAndOwed(
  held: Held,
  marker = /^Auto-refund pending: double-book/,
) {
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
      description: expect.stringMatching(marker),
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
      learnerUserId: buyer.userId,
      expertUserId: host.userId,
      paid: true,
      agreedPricePaise: 20_000,
      startsAt: held.startsAt,
      endsAt: new Date(held.startsAt.getTime() + HOUR_MS / 2),
    }),
  );
}

// Braces: Vitest runs a function returned from beforeEach as its cleanup.
beforeEach(() => {
  refundPayment.mockClear();
});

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

  it("cancels a trial whose overlap only the database refuses", async () => {
    const expert = await seedHost();
    const held = await seedTrialHold(expert);
    // The re-check finds a rival by its live seats; with none, only the constraint sees the session.
    await seedOneToOne(
      "consultation",
      expert,
      await seedLearner(),
      windowOf(held),
      {
        status: "APPROVED",
        isTentative: false,
        participantStatus: "CANCELLED",
      },
    );

    await capture(held);

    await expectCancelledAndOwed(held, /occurrence_no_confirmed_overlap/);
    expect(refundPayment).toHaveBeenCalledTimes(1);
  });

  it("cancels a trial paid the wrong amount and frees its time", async () => {
    const host = await seedHost();
    const held = await seedTrialHold(host);

    await handlePaymentSuccess(
      held.payment.paymentIntent,
      { appointmentType: "TRIAL", userId: held.buyer.userId },
      19_900,
    );

    await expectCancelledAndOwed(held, /^Auto-refund pending: capture amount/);
    expect(refundPayment).toHaveBeenCalledTimes(1);
    expect((await pickSameTime(host, held)).status).toBe("AWAITING_PAYMENT");
  });

  it("books a trial whose time is still its own", async () => {
    const expert = await seedHost();
    const held = await seedTrialHold(expert);
    // The expert's session right after the trial touches it and does not overlap.
    await seedOneToOne(
      "consultation",
      expert,
      await seedLearner(),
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

  it("ends when a late payment lands on its expired order, and its time stays free", async () => {
    const host = await seedHost();
    const held = await seedTrialHold(host);
    await lapse(held);
    await prisma.payment.update({
      where: { id: held.payment.id },
      data: { paymentStatus: "EXPIRED" },
    });

    await capture(held);

    // This door's refund settles at once, so nothing stays owed.
    await expectCancelledAndOwed(held, /^Auto-refunded: capture landed/);
    expect((await pickSameTime(host, held)).status).toBe("AWAITING_PAYMENT");
  });

  it("keeps a trial whose deadline is still ahead when an old order's payment lands", async () => {
    const held = await seedTrialHold(await seedHost());
    await prisma.payment.update({
      where: { id: held.payment.id },
      data: { paymentStatus: "EXPIRED" },
    });

    await capture(held);

    const trial = await readTrial(held);
    expect(trial.status).toBe("AWAITING_PAYMENT");
    expect(trial.appointment?.payments).toEqual([
      expect.objectContaining({
        description: expect.stringMatching(/^Auto-refunded: capture landed/),
      }),
    ]);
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

describe("a captured payment that lost its booking link", () => {
  /** The money was taken two hours ago and the payment points at no booking. */
  async function orphan(held: Held) {
    await prisma.payment.update({
      where: { id: held.payment.id },
      data: {
        paymentStatus: "SUCCEEDED",
        appointmentId: null,
        createdAt: new Date(Date.now() - 2 * HOUR_MS),
      },
    });
  }

  it("is healed onto its unpaid trial, which becomes SCHEDULED and paid", async () => {
    const held = await seedTrialHold(await seedHost());
    await orphan(held);

    await reconcileOrphanedPayments();

    expect(await readTrial(held)).toMatchObject({
      status: "SCHEDULED",
      paymentId: held.payment.id,
      paymentDueAt: null,
      appointment: {
        occurrences: [expect.objectContaining({ isTentative: false })],
      },
    });
  });

  it.each([
    [
      "of another amount",
      async (held: Held) => {
        await prisma.payment.update({
          where: { id: held.payment.id },
          data: { originalAmountPaise: BigInt(50_000) },
        });
      },
    ],
    [
      "made by the trial's expert",
      async (held: Held, host: SeededHost) => {
        await prisma.payment.update({
          where: { id: held.payment.id },
          data: { userId: host.userId },
        });
      },
    ],
  ])("never pays for a trial with a payment %s", async (_name, change) => {
    const host = await seedHost();
    const held = await seedTrialHold(host);
    await orphan(held);
    await change(held, host);

    await reconcileOrphanedPayments();

    expect(await readTrial(held)).toMatchObject({
      status: "AWAITING_PAYMENT",
      paymentId: null,
    });
    expect(
      await prisma.payment.findUniqueOrThrow({
        where: { id: held.payment.id },
        select: { appointmentId: true },
      }),
    ).toEqual({ appointmentId: null });
    expect(refundPayment).not.toHaveBeenCalled();
  });

  it("is refunded when the lapsed trial's time is another buyer's live hold", async () => {
    const host = await seedHost();
    const held = await seedTrialHold(host);
    await lapse(held);
    await orphan(held);
    const next = await pickSameTime(host, held);

    await reconcileOrphanedPayments();

    await expectCancelledAndOwed(held);
    // The money is parked as unbooked cash, never as a sale.
    expect(
      await prisma.ledgerTransaction.findMany({
        where: { paymentId: held.payment.id },
        select: { kind: true },
      }),
    ).toEqual([{ kind: "UNAPPLIED_RECEIPT" }]);
    expect(
      await prisma.appointmentOccurrence.count({
        where: { appointmentId: next.appointmentId, deletedAt: null },
      }),
    ).toBe(1);
  });
});
