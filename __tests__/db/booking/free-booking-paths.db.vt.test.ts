/**
 * The free booking writes end to end on real Postgres: a free webinar seat
 * confirms on the no-gateway rail with no tax invoice, a free trial request
 * commits its trial with both bells and both emails staged, and a consultation
 * that checkout confirms itself stages its booked notice. Run with
 * `scripts/dev/db-tier-local.sh --log-statements` to count their statements.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { toPlain } from "../../../lib/data/serialize";
import { EARNINGS_PAYMENT_INCLUDE } from "../../../lib/payments/payouts/earnings-service";
import { APPOINTMENT_FOR_EMAILS_INCLUDE } from "../../../lib/payments/webhooks/staged-emails";
import { futureAt, seedHost, type SeededConsultee } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { seedWalletMember } from "./harness-overage";
import {
  seatCheckoutInput,
  seedHeldSeat,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";
import { sessionUser } from "./harness-edges.vt";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async function () {
    return {
      id: `order_${randomUUID()}`,
      client_secret: null,
    };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn(async () => true),
}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () => ({
  ...(await (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock()),
  trialRequestRefusal: async () => null,
  spendTrialRequest: async () => undefined,
}));
vi.mock("../../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).noFlushMock(),
);
vi.mock("../../../lib/novu/org-workflows", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
// React Email's renderer needs ESM dynamic import, which jest lacks; rendering issues no statement.
vi.mock("../../../lib/email/render", () => ({
  __esModule: true,
  renderEmail: async () => ({ html: "<p>rendered</p>", text: "rendered" }),
}));
// Chat channels are made after the response; they are not on the counted path.

import { handleCheckout } from "../../../lib/payments/checkout";
import { POST as requestTrial } from "../../../app/api/trials/route";

it("a free webinar seat is confirmed on the no-gateway rail with no invoice", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  const buyer = await seedSeatBuyer();

  await handleCheckout(
    seatCheckoutInput(webinar, `free-seat-${randomUUID()}`),
    buyer.userId,
  );

  const payment = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId },
    select: { id: true, paymentStatus: true, amountPaise: true },
  });
  expect(payment.paymentStatus).toBe("SUCCEEDED");
  expect(Number(payment.amountPaise)).toBe(0);
  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    select: { status: true, paymentId: true },
  });
  expect(seat).toEqual({ status: "CONFIRMED", paymentId: payment.id });
  expect(
    await prisma.consumerInvoice.count({ where: { paymentId: payment.id } }),
  ).toBe(0);
  // No capture follows a free seat, so checkout stages its booked bell itself.
  const booked = await prisma.notificationOutbox.findMany({
    where: {
      workflowId: "appointment-booked",
      recipients: { has: buyer.userId },
    },
    select: { id: true },
  });
  expect(booked).toHaveLength(1);

  // The joined earnings read returns what the per-relation read does.
  const earningsRead = (relationLoadStrategy: "join" | "query") =>
    prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      include: EARNINGS_PAYMENT_INCLUDE,
      relationLoadStrategy,
    });
  const joined = toPlain(await earningsRead("join"));
  expect(joined).toEqual(toPlain(await earningsRead("query")));
  expect(joined.appointment?.webinar?.webinarPlan.expertProfile?.id).toBe(
    webinar.host.expertProfileId,
  );
});

it("a free checkout takes over the HELD seat a lapsed card order left, and records the registration", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 50_000 });
  // The card attempt lapsed while the event cost ₹500; no sweep has released its seat yet.
  const { buyer, payment } = await seedHeldSeat(webinar, {
    status: "EXPIRED",
    expiresAt: new Date(Date.now() - 60_000),
  });
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { pricePaise: BigInt(0) },
  });

  await handleCheckout(
    seatCheckoutInput(webinar, `stale-hold-${randomUUID()}`),
    buyer.userId,
  );

  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    select: { id: true, status: true, paymentId: true },
  });
  expect(seat).toMatchObject({ status: "CONFIRMED", paymentId: payment.id });
  expect(
    await prisma.payment.findUniqueOrThrow({
      where: { id: payment.id },
      select: { paymentStatus: true },
    }),
  ).toEqual({ paymentStatus: "SUCCEEDED" });
  const history = await prisma.bookingStatusHistory.findMany({
    where: { entity: "SEAT", entityId: seat.id },
    select: { reason: true, fromStatus: true, toStatus: true },
  });
  expect(history).toEqual([
    { reason: "registered", fromStatus: "HELD", toStatus: "CONFIRMED" },
  ]);
});

it("a moved webinar sells against its live session, not the replaced one", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  // The original time moved: its row is a past RESCHEDULED tombstone, read first.
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: {
      completionStatus: "RESCHEDULED",
      startsAt: new Date(Date.now() - 3 * 3_600_000),
      endsAt: new Date(Date.now() - 2 * 3_600_000),
    },
  });
  await prisma.appointmentOccurrence.create({
    data: {
      appointmentId: webinar.appointmentId,
      ordinal: 2,
      startsAt: webinar.startsAt,
      endsAt: webinar.endsAt,
      isTentative: false,
      expertProfileId: webinar.host.expertProfileId,
    },
  });
  const buyer = await seedSeatBuyer();

  await handleCheckout(
    seatCheckoutInput(webinar, `moved-seat-${randomUUID()}`),
    buyer.userId,
  );

  const seat = await prisma.appointmentParticipant.findFirstOrThrow({
    where: { appointmentId: webinar.appointmentId, userId: buyer.userId },
    select: { status: true },
  });
  expect(seat.status).toBe("CONFIRMED");
});

it("a free trial request commits its trial with both bells and both emails", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.mentorshipPlan.create({
    data: {
      title: "Free trial plan",
      pricePaise: BigInt(400_000),
      expertProfileId: host.expertProfileId,
      sessionsPerWeek: 1,
      durationInMonths: 1,
      sessionDurationInHours: 1,
      totalSessions: 4,
      trialEnabled: true,
      trialDurationMinutes: 30,
      trialPricePaise: BigInt(0),
    },
  });
  const buyer = await seedBuyer();
  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  const startsAt = futureAt(3, 10);

  const res = await requestTrial(
    new NextRequest("http://localhost/api/trials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: host.expertProfileId,
        mentorshipPlanId: plan.id,
        slot: {
          startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + 30 * 60_000).toISOString(),
        },
      }),
    }),
  );

  expect(res.status).toBe(201);
  const { data } = (await res.json()) as { data: { id: string } };
  const trial = await prisma.trial.findUniqueOrThrow({
    where: { id: data.id },
    select: { status: true },
  });
  expect(trial.status).toBe("SCHEDULED");
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      workflowId: "trial-session-scheduled",
      recipients: { hasSome: [buyer.userId, host.userId] },
    },
    select: { recipients: true, kind: true },
  });
  expect(bells.map((b) => b.recipients).sort()).toEqual(
    [[buyer.userId], [host.userId]].sort(),
  );
  expect(bells.every((b) => b.kind === "SINGLE")).toBe(true);
  expect(
    await prisma.emailOutbox.count({
      where: { entityRef: `trial:${data.id}` },
    }),
  ).toBe(2);
});

describe("a consultation that checkout confirms itself", () => {
  const OLD_GSTIN = process.env.PLATFORM_GSTIN;
  // Organisation rails need a GST-registered platform.
  beforeAll(() => {
    process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
  });
  afterAll(() => {
    if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
    else process.env.PLATFORM_GSTIN = OLD_GSTIN;
  });

  /** Checks out a consultation on a fresh host who publishes every hour; `pricePaise` sets the plan's price. */
  async function checkoutConsultation(
    pricePaise: number,
    fund?: (buyer: SeededConsultee) => Promise<{ orgId: string }>,
  ) {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await seedConsultationPlan(host, "Booked notice call");
    await prisma.consultationPlan.update({
      where: { id: plan.id },
      data: { pricePaise: BigInt(pricePaise) },
    });
    const buyer = await seedBuyer();
    const funded = fund ? await fund(buyer) : null;
    const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
      where: { expertProfileId: host.expertProfileId },
      select: { id: true },
    });
    await handleCheckout(
      {
        ...consultationCheckout(
          plan.id,
          futureAt(4, 11),
          `booked-${randomUUID()}`,
        ),
        availabilityWindowCustomId: published.id,
        ...(funded ? { organizationId: funded.orgId } : {}),
      },
      buyer.userId,
    );
    const payment = await prisma.payment.findFirstOrThrow({
      where: { userId: buyer.userId },
      select: {
        id: true,
        paymentStatus: true,
        paymentIntent: true,
        appointmentId: true,
      },
    });
    const bells = (workflowId: string) =>
      prisma.notificationOutbox.findMany({
        where: {
          workflowId,
          recipients: { hasSome: [buyer.userId, host.userId] },
        },
        select: { recipients: true },
      });
    const booked = await bells("appointment-booked");
    return {
      payment,
      bookedRecipients: [...new Set(booked.flatMap((b) => b.recipients))],
      receiptBells: (await bells("payment-success")).length,
      bookedEmails: await prisma.emailOutbox.count({
        where: {
          emailType: "APPOINTMENT_BOOKED",
          entityRef: `appointment:${payment.appointmentId}`,
        },
      }),
      receiptEmails: await prisma.emailOutbox.count({
        where: {
          emailType: "PAYMENT_SUCCESS",
          entityRef: `payment:${payment.id}`,
        },
      }),
      people: [buyer.userId, host.userId].sort(),
    };
  }

  it.each([
    ["wallet-funded", "org_wallet_", 150_000, true],
    ["₹0", "free_", 0, false],
  ])(
    "a %s consultation stages its booked bell and emails for the buyer and the host, and no receipt",
    async (_rail, intentPrefix, pricePaise, walletFunded) => {
      const booked = await checkoutConsultation(
        pricePaise,
        walletFunded
          ? (buyer) => seedWalletMember(buyer.userId, 1_000_000)
          : undefined,
      );

      expect(booked.payment.paymentStatus).toBe("SUCCEEDED");
      expect(booked.payment.paymentIntent.startsWith(intentPrefix)).toBe(true);
      expect(booked.bookedRecipients.sort()).toEqual(booked.people);
      expect(booked.bookedEmails).toBe(2);
      expect(booked.receiptBells).toBe(0);
      expect(booked.receiptEmails).toBe(0);
    },
  );

  it("a card consultation waits for its capture to announce it", async () => {
    const booked = await checkoutConsultation(150_000);

    expect(booked.payment.paymentStatus).toBe("PENDING");
    expect(booked.bookedRecipients).toEqual([]);
    expect(booked.bookedEmails).toBe(0);
  });

  it("the joined notice read returns what the per-relation read does, for a consultation and a webinar", async () => {
    const consultation = await checkoutConsultation(0);
    const webinar = await seedWebinar({ capacity: 20, price: 0 });
    const appointmentIds = [
      consultation.payment.appointmentId,
      webinar.appointmentId,
    ].filter((id): id is string => id !== null);
    expect(appointmentIds).toHaveLength(2);
    for (const appointmentId of appointmentIds) {
      const noticeRead = (relationLoadStrategy: "join" | "query") =>
        prisma.appointment.findUniqueOrThrow({
          where: { id: appointmentId },
          include: APPOINTMENT_FOR_EMAILS_INCLUDE,
          relationLoadStrategy,
        });
      expect(toPlain(await noticeRead("join"))).toEqual(
        toPlain(await noticeRead("query")),
      );
    }
  });
});
