/**
 * "Request again" on a booking whose pay window closed while its order is still
 * PENDING closes the old order first, on real Postgres:
 *  - the click expires the order and returns what its checkout consumed, once;
 *  - a late capture afterwards is refunded and never confirms the old booking;
 *  - a capture that won first refuses the click, and nothing is closed;
 *  - a capture the gateway holds but the app has not recorded yet closes nothing;
 *  - a capture landing between the gateway check and the commit is refunded once;
 *  - an open move, or a capture kept after a partial refund, refuses the click;
 *  - a second click changes nothing; an open window and a stranger are refused;
 *  - a pay-first hold, a trial and a webinar seat close the same way.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
} from "./harness";
import { publishEveryHour, seedPaidTrialHold } from "./harness-host";
import { seedHeldSeat, seedWebinar } from "./harness-seats";
import {
  consumedBy,
  RETURNED,
  seedCheckoutConsumption,
  STILL_SPENT,
} from "./harness-consumed";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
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
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges")>("./harness-edges")
  ).rateLimitMock(),
);
const mockGateway = vi.hoisted(() => ({
  cancelRazorpayOrder: vi.fn(async (_orderId: string) => "no_live_payment"),
  readRazorpayOrderHolding: vi.fn(async function (
    _orderId: string,
  ): Promise<
    import("../../../lib/payments/core/razorpay").RazorpayOrderHolding
  > {
    return {
      kind: "empty",
      onlyFailed: false,
    };
  }),
}));
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: (orderId: string) =>
    mockGateway.cancelRazorpayOrder(orderId),
  readRazorpayOrderHolding: (orderId: string) =>
    mockGateway.readRazorpayOrderHolding(orderId),
}));
const mockReport = vi.hoisted(() => ({ message: vi.fn() }));
vi.mock("../../../lib/observability/report", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/observability/report")
  >("../../../lib/observability/report");
  return {
    ...actual,
    reportSentryMessage: (
      ...args: Parameters<typeof actual.reportSentryMessage>
    ) => {
      mockReport.message(...args);
      return actual.reportSentryMessage(...args);
    },
  };
});
const mockLock = vi.hoisted(() => ({ busy: false }));
vi.mock("../../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/appointmentlock")
  >("../../../utils/appointmentlock");
  return {
    ...actual,
    withAppointmentLock: async (
      ...args: Parameters<typeof actual.withAppointmentLock>
    ) => {
      if (mockLock.busy) throw new actual.AppointmentBusyError(args[0]);
      return actual.withAppointmentLock(...args);
    },
  };
});

import { closeOrderForRequestAgain } from "../../../lib/booking/request-again";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { refundDoor } from "./harness-edges";

const PRICE_PAISE = 80_000;
const CLOSED_MINUTES_AGO = 5;

/** An approved request whose pay link closed five minutes ago, its time still free, its checkout having spent credit, a code and an engagement. */
async function lapsedApproval(
  shape: { status?: "PENDING" | "SUCCEEDED"; expiresAt?: Date } = {},
) {
  const startsAt = futureAt(4, 10);
  const host = await seedHost();
  const learner = await seedLearner();
  const request = await seedOneToOne(
    "consultation",
    host,
    learner,
    { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
    {
      status: "APPROVED_PENDING_PAYMENT",
      bookingSource: "REQUEST_SUBMITTED",
      isTentative: true,
      payment: {
        status: shape.status ?? "PENDING",
        amount: PRICE_PAISE,
        expiresAt:
          shape.expiresAt ?? new Date(Date.now() - CLOSED_MINUTES_AGO * 60_000),
      },
    },
  );
  const consumption = await seedCheckoutConsumption(
    learner.userId,
    request.payment!.id,
    PRICE_PAISE,
  );
  return { host, learner, request, consumption };
}

const click = (appointmentId: string, userId: string) =>
  closeOrderForRequestAgain({ appointmentId, userId });

const capture = (request: Awaited<ReturnType<typeof seedOneToOne>>) =>
  handlePaymentSuccess(
    request.payment!.paymentIntent,
    request.captureMetadata,
    Number(request.payment!.amountPaise),
  );

const consultationStatus = async (id: string) =>
  (
    await prisma.consultation.findUniqueOrThrow({
      where: { id },
      select: { status: true },
    })
  ).status;

const paymentStatus = async (id: string) =>
  (
    await prisma.payment.findUniqueOrThrow({
      where: { id },
      select: { paymentStatus: true },
    })
  ).paymentStatus;

describe("Request again closes the old order first", () => {
  beforeEach(() => {
    refundDoor.refundBookingPayment.mockClear();
    mockGateway.cancelRazorpayOrder.mockClear();
    mockGateway.readRazorpayOrderHolding.mockClear();
    mockReport.message.mockClear();
    mockLock.busy = false;
  });

  it("closes the open order and returns what its checkout consumed, once", async () => {
    const { learner, request, consumption } = await lapsedApproval();

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: true, closed: 1 },
    );
    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: true, closed: 0 },
    );

    expect(await paymentStatus(request.payment!.id)).toBe("EXPIRED");
    expect(await consultationStatus(request.consultationId!)).toBe("EXPIRED");
    expect(await consumedBy(consumption)).toEqual(RETURNED);
    const hold = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: request.occurrenceId },
      select: { completionStatus: true, deletedAt: true },
    });
    expect(hold.completionStatus).toBe("CANCELLED");
    expect(hold.deletedAt).not.toBeNull();
    const edge = await prisma.bookingStatusHistory.findFirstOrThrow({
      where: { entityId: request.consultationId!, toStatus: "EXPIRED" },
      select: { fromStatus: true, reason: true, actorUserId: true },
    });
    expect(edge).toEqual({
      fromStatus: "APPROVED_PENDING_PAYMENT",
      reason: "REQUESTED_AGAIN",
      actorUserId: learner.userId,
    });
  });

  it("a late capture after the click is refunded and never confirms the old booking", async () => {
    const { learner, request } = await lapsedApproval();
    await click(request.appointmentId, learner.userId);

    expect(await capture(request)).toBe("captured_after_release");

    expect(await consultationStatus(request.consultationId!)).toBe("EXPIRED");
    expect(refundDoor.refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: request.payment!.id }),
    );
    // The refunded capture is not a confirmed booking, so a later click still goes through.
    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: true, closed: 0 },
    );
  });

  it("a capture that won first refuses the click, and nothing is closed", async () => {
    const { learner, request, consumption } = await lapsedApproval();
    await capture(request);
    expect(await consultationStatus(request.consultationId!)).toBe("APPROVED");

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: false, code: "ALREADY_PAID" },
    );

    expect(await paymentStatus(request.payment!.id)).toBe("SUCCEEDED");
    expect(await consultationStatus(request.consultationId!)).toBe("APPROVED");
    expect(await consumedBy(consumption)).toEqual(STILL_SPENT);
  });

  it("a click racing a capture either closes the order or is refused, never both", async () => {
    const { learner, request } = await lapsedApproval();

    const [clicked, captured] = await Promise.all([
      click(request.appointmentId, learner.userId),
      capture(request),
    ]);

    const outcome = {
      click: clicked.ok ? "closed" : clicked.code,
      capture: captured,
      request: await consultationStatus(request.consultationId!),
      refunded: refundDoor.refundBookingPayment.mock.calls.length > 0,
    };
    expect([
      {
        click: "closed",
        capture: "captured_after_release",
        request: "EXPIRED",
        refunded: true,
      },
      {
        click: "ALREADY_PAID",
        capture: "confirmed",
        request: "APPROVED",
        refunded: false,
      },
    ]).toContainEqual(outcome);
  });

  it("a capture kept after a partial refund still refuses the click", async () => {
    const { learner, request } = await lapsedApproval();
    await capture(request);
    await prisma.refund.create({
      data: {
        paymentId: request.payment!.id,
        amountPaise: BigInt(100),
        status: "SUCCEEDED",
        refundId: `rfnd_dbtier_${randomUUID()}`,
        paymentGateway: "RAZORPAY",
      },
    });

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: false, code: "ALREADY_PAID" },
    );
    expect(await consultationStatus(request.consultationId!)).toBe("APPROVED");
  });

  it("a capture the gateway holds but the app has not recorded closes nothing", async () => {
    const { learner, request, consumption } = await lapsedApproval();
    await prisma.payment.update({
      where: { id: request.payment!.id },
      data: { isMockPayment: false },
    });
    mockGateway.cancelRazorpayOrder.mockResolvedValueOnce("has_live_payment");

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: false, code: "PAYMENT_IN_PROGRESS" },
    );

    expect(mockGateway.cancelRazorpayOrder).toHaveBeenCalledWith(
      request.payment!.paymentIntent,
    );
    // Still PENDING, so payment reconciliation finds the capture and confirms it.
    expect(await paymentStatus(request.payment!.id)).toBe("PENDING");
    expect(await consumedBy(consumption)).toEqual(STILL_SPENT);
    expect(await capture(request)).toBe("confirmed");
    expect(await consultationStatus(request.consultationId!)).toBe("APPROVED");
    expect(refundDoor.refundBookingPayment).not.toHaveBeenCalled();
  });

  it("a capture that lands between the check and the commit is refunded once", async () => {
    const { learner, request } = await lapsedApproval();
    await prisma.payment.update({
      where: { id: request.payment!.id },
      data: { isMockPayment: false },
    });
    const gatewayPaymentId = `pay_dbtier_${randomUUID()}`;
    mockGateway.readRazorpayOrderHolding.mockResolvedValueOnce({
      kind: "captured",
      paymentId: gatewayPaymentId,
      amountPaise: PRICE_PAISE,
    });

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: true, closed: 1 },
    );

    expect(mockGateway.readRazorpayOrderHolding).toHaveBeenCalledWith(
      request.payment!.paymentIntent,
    );
    expect(await consultationStatus(request.consultationId!)).toBe("EXPIRED");
    expect(refundDoor.refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(refundDoor.refundBookingPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: request.payment!.id }),
    );
    // The webhook arriving afterwards changes nothing more.
    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      PRICE_PAISE,
      gatewayPaymentId,
    );
    expect(refundDoor.refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(await consultationStatus(request.consultationId!)).toBe("EXPIRED");
  });

  it("a dollar capture beside the rupee one is kept for an operator, and the rupees go back", async () => {
    const { learner, request } = await lapsedApproval();
    await prisma.payment.update({
      where: { id: request.payment!.id },
      data: { isMockPayment: false },
    });
    const foreign = `pay_usd_${randomUUID()}`;
    mockGateway.readRazorpayOrderHolding.mockResolvedValueOnce({
      kind: "captured",
      paymentId: `pay_inr_${randomUUID()}`,
      amountPaise: PRICE_PAISE,
      foreign: [{ paymentId: foreign, amount: 900, currency: "USD" }],
    });

    await click(request.appointmentId, learner.userId);

    expect(refundDoor.refundBookingPayment).toHaveBeenCalledTimes(1);
    expect(
      await prisma.parkedCapture.count({
        where: { gatewayPaymentId: foreign, reason: "NOT_INR", status: "OPEN" },
      }),
    ).toBe(1);
  });

  it("a re-check the gateway cannot answer keeps the close and reports once", async () => {
    const { learner, request } = await lapsedApproval();
    await prisma.payment.update({
      where: { id: request.payment!.id },
      data: { isMockPayment: false },
    });
    mockGateway.readRazorpayOrderHolding.mockRejectedValueOnce(
      new Error("gateway down"),
    );

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: true, closed: 1 },
    );

    expect(await paymentStatus(request.payment!.id)).toBe("EXPIRED");
    expect(await consultationStatus(request.consultationId!)).toBe("EXPIRED");
    expect(
      mockReport.message.mock.calls.filter(([m]) =>
        String(m).startsWith("REQUEST_AGAIN_RECHECK_FAILED"),
      ),
    ).toHaveLength(1);
  });

  it("a stale click leaves an open move and its order alone", async () => {
    const { host, learner, request, consumption } = await lapsedApproval();
    // The committed state the move route writes from a lapsed approval.
    await prisma.consultation.update({
      where: { id: request.consultationId! },
      data: { status: "PENDING" },
    });
    await prisma.appointmentOccurrence.update({
      where: { id: request.occurrenceId },
      data: { completionStatus: "RESCHEDULED" },
    });
    const move = await prisma.rescheduleRequest.create({
      data: {
        appointmentId: request.appointmentId,
        initiatorRole: "EXPERT",
        initiatedById: host.userId,
        releasedOccurrenceIds: [request.occurrenceId],
        originStatus: "APPROVED_PENDING_PAYMENT",
        expiresAt: new Date(Date.now() + 24 * HOUR_MS),
        openForAppointmentId: request.appointmentId,
      },
    });

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: false, code: "NOT_CLOSABLE" },
    );

    expect(await paymentStatus(request.payment!.id)).toBe("PENDING");
    expect(await consumedBy(consumption)).toEqual(STILL_SPENT);
    const after = await prisma.rescheduleRequest.findUniqueOrThrow({
      where: { id: move.id },
      select: { openForAppointmentId: true },
    });
    expect(after.openForAppointmentId).toBe(request.appointmentId);
    const released = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: request.occurrenceId },
      select: { deletedAt: true },
    });
    expect(released.deletedAt).toBeNull();
  });

  it("a stranger is told not found even while the booking is locked", async () => {
    const { request } = await lapsedApproval();
    const stranger = await seedLearner();
    mockLock.busy = true;

    await expect(
      click(request.appointmentId, stranger.userId),
    ).resolves.toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("refuses a window that is still open, and a booking that is not the caller's", async () => {
    const { learner, request, consumption } = await lapsedApproval({
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    const stranger = await seedLearner();

    await expect(click(request.appointmentId, learner.userId)).resolves.toEqual(
      { ok: false, code: "PAY_WINDOW_OPEN" },
    );
    await expect(
      click(request.appointmentId, stranger.userId),
    ).resolves.toEqual({ ok: false, code: "NOT_FOUND" });

    expect(await paymentStatus(request.payment!.id)).toBe("PENDING");
    expect(await consumedBy(consumption)).toEqual(STILL_SPENT);
  });

  it("a pay-first hold expires like the abandoned-payment pass expires it", async () => {
    const startsAt = futureAt(4, 12);
    const learner = await seedLearner();
    const hold = await seedOneToOne(
      "consultation",
      await seedHost(),
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) },
      {
        status: "PENDING",
        bookingSource: "DIRECT_CHECKOUT",
        isTentative: true,
        payment: {
          status: "PENDING",
          expiresAt: new Date(Date.now() - 60_000),
        },
      },
    );

    await expect(click(hold.appointmentId, learner.userId)).resolves.toEqual({
      ok: true,
      closed: 1,
    });

    expect(await paymentStatus(hold.payment!.id)).toBe("EXPIRED");
    expect(await consultationStatus(hold.consultationId!)).toBe("EXPIRED");
    const appointment = await prisma.appointment.findUniqueOrThrow({
      where: { id: hold.appointmentId },
      select: { deletedAt: true },
    });
    expect(appointment.deletedAt).not.toBeNull();
    const seat = await prisma.appointmentParticipant.findFirstOrThrow({
      where: { appointmentId: hold.appointmentId, userId: learner.userId },
      select: { status: true },
    });
    expect(seat.status).toBe("CANCELLED");
  });

  it("a paid trial's lapsed order closes, the trial is cancelled and its time is announced", async () => {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Request again trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: host.expertProfileId,
        sessionsPerWeek: 1,
        durationInMonths: 1,
        sessionDurationInHours: 1,
        totalSessions: 4,
        trialEnabled: true,
        trialDurationMinutes: 30,
        trialPricePaise: BigInt(20_000),
      },
    });
    const { buyer, trial, payment, startsAt } = await seedPaidTrialHold(
      host,
      plan.id,
      new Date(Date.now() - 60_000),
    );

    const waiting = await seedLearner();
    const interest = await prisma.windowBackupInterest.create({
      data: {
        expertProfileId: host.expertProfileId,
        userId: waiting.userId,
        windowStart: startsAt,
        windowEnd: new Date(startsAt.getTime() + 30 * 60_000),
        planKind: "MENTORSHIP",
      },
    });

    await expect(click(trial.appointmentId, buyer.userId)).resolves.toEqual({
      ok: true,
      closed: 1,
    });

    expect(await paymentStatus(payment.id)).toBe("EXPIRED");
    const row = await prisma.trial.findUniqueOrThrow({
      where: { id: trial.id },
      select: { status: true, pendingPaymentUrl: true },
    });
    expect(row).toEqual({ status: "CANCELLED", pendingPaymentUrl: null });
    // The learner waiting on the released time hears it is free.
    const heard = await prisma.windowBackupInterest.findUniqueOrThrow({
      where: { id: interest.id },
      select: { status: true },
    });
    expect(heard.status).toBe("NOTIFIED");
  });

  it("a webinar seat's lapsed order closes only the caller's seat", async () => {
    const webinar = await seedWebinar();
    const mine = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: new Date(Date.now() - 60_000),
    });
    const theirs = await seedHeldSeat(webinar, {
      status: "PENDING",
      expiresAt: new Date(Date.now() - 60_000),
    });

    await expect(
      click(webinar.appointmentId, mine.buyer.userId),
    ).resolves.toEqual({ ok: true, closed: 1 });

    expect(await paymentStatus(mine.payment.id)).toBe("EXPIRED");
    expect(await paymentStatus(theirs.payment.id)).toBe("PENDING");
    const seats = await prisma.appointmentParticipant.findMany({
      where: { appointmentId: webinar.appointmentId, role: "LEARNER" },
      select: { userId: true, status: true },
    });
    expect(Object.fromEntries(seats.map((s) => [s.userId, s.status]))).toEqual({
      [mine.buyer.userId]: "CANCELLED",
      [theirs.buyer.userId]: "HELD",
    });
  });
});
