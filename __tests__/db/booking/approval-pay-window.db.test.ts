/**
 * An unpaid approval must leave the client time to pay before the session:
 *  - the detail PATCH refuses it (409 TOO_CLOSE_TO_START) before any status
 *    write when the first session is under the unpaid lead time away;
 *  - a pay-link mint that can no longer open a window lapses the approval
 *    (EXPIRED, holds released) instead of leaving it awaiting payment.
 */
import "./harness-empty-orders";
import { describe, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { seedLearner, seedHost, seedOneToOne } from "./harness";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async function () {
    return {
      id: `order_${randomUUID()}`,
      client_secret: `order_${randomUUID()}`,
    };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));
vi.mock("../../../lib/novu", () => {
  const noop = vi.fn(async () => []);
  return new Proxy(
    {},
    {
      // Not a thenable: the mint loads these modules with a dynamic import.
      has: (_target, prop) => prop !== "then",
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
vi.mock("../../../lib/email", () => {
  const noop = vi.fn(async function () {
    return { success: true };
  });
  return new Proxy(
    {},
    {
      // Not a thenable: the mint loads these modules with a dynamic import.
      has: (_target, prop) => prop !== "then",
      get: (_target, prop) =>
        prop === "then" ? undefined : prop === "__esModule" ? true : noop,
    },
  );
});
const sessionUser = vi.hoisted(() => ({
  current: null as null | Record<string, unknown>,
}));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireApiAuth: async () => ({ session: { user: sessionUser.current } }),
  isPrivileged: () => false,
}));
const mockRefundPayment = vi.hoisted(() =>
  vi.fn(async function (_input: unknown) {
    return {
      status: "SUCCEEDED",
    };
  }),
);
vi.mock("../../../lib/payments/operations/refund", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/operations/refund")
  >("../../../lib/payments/operations/refund")),
  refundPayment: (input: unknown) => mockRefundPayment(input),
}));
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

import { PATCH as patchConsultation } from "../../../app/api/bookings/consultations/[consultationId]/route";
import { mintApprovalPaymentAfterCommit } from "../../../lib/booking/approve-request";
import { createPaymentIntent } from "../../../lib/payments/index";
import {
  resolvePayPage,
  TIME_TAKEN_MESSAGE,
  UNPAYABLE_MESSAGE,
} from "../../../lib/payments/pay-page";
import { handlePaymentSuccess } from "../../../lib/payments/webhooks/handlers";
import { cleanupExpiredApprovalPendingPayments } from "../../../scripts/payments/cleanup-abandoned-payments";

const MIN = 60_000;
const inMinutes = (m: number) => {
  const d = new Date(Date.now() + m * MIN);
  d.setUTCMinutes(d.getUTCMinutes() < 30 ? 30 : 60, 0, 0);
  return d;
};

describe("unpaid approval pay window", () => {
  it("the detail PATCH refuses an unpaid approval for a session under 2 h away, before writing", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const startsAt = inMinutes(60);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "PENDING",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    sessionUser.current = {
      id: host.userId,
      expertProfileId: host.expertProfileId,
    };

    const response = await patchConsultation(
      new NextRequest(
        `https://x.test/api/bookings/consultations/${request.consultationId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "APPROVED" }),
        },
      ),
      { params: Promise.resolve({ consultationId: request.consultationId! }) },
    );

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(JSON.stringify(body)).toContain("TOO_CLOSE_TO_START");
    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: request.consultationId! },
      select: { status: true },
    });
    expect(row.status).toBe("PENDING");
  }, 30_000);

  it("a mint that can no longer open a pay window lapses the approval and releases its hold", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    // The next half hour at least 15 min away: 15–45 min out, so the pay
    // window (closing 15 min before) is always under the 30-min minimum.
    const startsAt = new Date(Math.ceil(Date.now() / (30 * MIN)) * 30 * MIN);
    if (startsAt.getTime() - Date.now() < 15 * MIN) {
      startsAt.setTime(startsAt.getTime() + 30 * MIN);
    }
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );

    const outcome = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: request.consultationId!,
    });

    expect(outcome.status).toBe("lapsed");
    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: request.consultationId! },
      select: { status: true },
    });
    expect(row.status).toBe("EXPIRED");
    const hold = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: request.occurrenceId },
      select: { completionStatus: true, deletedAt: true },
    });
    expect(hold.completionStatus).toBe("CANCELLED");
    expect(hold.deletedAt).not.toBeNull();
    expect(
      await prisma.payment.count({
        where: {
          appointmentId: request.appointmentId,
          paymentStatus: "PENDING",
        },
      }),
    ).toBe(0);
  }, 30_000);

  it("a window clamped by the first session is the deadline the client is told, not 24 h", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const startsAt = inMinutes(180);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
      },
    );
    const email = (await import("../../../lib/email")) as unknown as {
      sendPaymentLinkEmail: Mock;
    };
    const novu = (await import("../../../lib/novu")) as unknown as {
      notifyPaymentLink: Mock;
    };
    email.sendPaymentLinkEmail.mockClear();
    novu.notifyPaymentLink.mockClear();

    const outcome = await mintApprovalPaymentAfterCommit({
      kind: "consultation",
      id: request.consultationId!,
    });

    const closesAt = new Date(startsAt.getTime() - 15 * MIN);
    expect(outcome).toMatchObject({ status: "minted", payExpiresAt: closesAt });
    const row = await prisma.payment.findFirstOrThrow({
      where: { appointmentId: request.appointmentId, paymentStatus: "PENDING" },
      select: { expiresAt: true },
    });
    expect(row.expiresAt).toEqual(closesAt);
    // Each proxy answers every export with one mock, so keep the calls that
    // carried a deadline: the bell and the email.
    const told = [
      ...email.sendPaymentLinkEmail.mock.calls,
      ...novu.notifyPaymentLink.mock.calls,
    ]
      .map((args: unknown[]) =>
        args
          .map((arg) => (arg as { expiresAt?: unknown } | null)?.expiresAt)
          .find((value) => value instanceof Date),
      )
      .filter((value) => value !== undefined);
    expect(told).toEqual([closesAt, closesAt]);
  }, 30_000);

  it.each([
    ["was sold to someone else", true],
    ["is still free", false],
  ])(
    "a lapsed pay link whose hour %s: an order only when it is free",
    async (_name, sold) => {
      const host = await seedHost();
      const learner = await seedLearner();
      const startsAt = inMinutes(3 * 24 * 60);
      const window = {
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * MIN),
      };
      const request = await seedOneToOne(
        "consultation",
        host,
        learner,
        window,
        {
          status: "APPROVED_PENDING_PAYMENT",
          bookingSource: "REQUEST_SUBMITTED",
          isTentative: true,
          payment: {
            status: "PENDING",
            expiresAt: new Date(Date.now() - MIN),
          },
        },
      );
      if (sold) {
        await seedOneToOne("consultation", host, await seedLearner(), window, {
          status: "APPROVED",
          isTentative: false,
          payment: { status: "SUCCEEDED" },
        });
      }

      const outcome = await mintApprovalPaymentAfterCommit({
        kind: "consultation",
        id: request.consultationId!,
      });

      const row = await prisma.payment.findUniqueOrThrow({
        where: { id: request.payment!.id },
        select: { paymentIntent: true, expiresAt: true },
      });
      if (sold) {
        expect(outcome).toMatchObject({
          status: "mint_failed",
          error: { code: "SCHEDULE_CONFLICT" },
        });
        expect(row.paymentIntent).toBe(request.payment!.paymentIntent);
        // The pay page says so and leads to the expert's page for another time.
        expect(
          await resolvePayPage(request.payment!.id, learner.userId),
        ).toEqual({
          kind: "unpayable",
          doneHref: `/dashboard/learner/${learner.learnerProfileId}/appointments/${request.appointmentId}`,
          message: TIME_TAKEN_MESSAGE,
          pickHref: `/explore/experts/${host.expertProfileId}`,
        });
      } else {
        expect(outcome.status).toBe("minted");
        expect(row.paymentIntent).not.toBe(request.payment!.paymentIntent);
        expect(row.expiresAt!.getTime()).toBeGreaterThan(Date.now());
      }
    },
    30_000,
  );

  it("a lapsed pay link whose new order fails for any other reason keeps the general answer", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const startsAt = inMinutes(3 * 24 * 60);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: { status: "PENDING", expiresAt: new Date(Date.now() - MIN) },
      },
    );
    vi.mocked(createPaymentIntent).mockRejectedValueOnce(
      new Error("gateway down"),
    );

    const state = await resolvePayPage(request.payment!.id, learner.userId);

    expect(state).toMatchObject({
      kind: "unpayable",
      message: UNPAYABLE_MESSAGE,
    });
    expect(state).not.toHaveProperty("pickHref");
  }, 30_000);

  it("a capture after the first session started closes the request, releases its hold and refunds in full", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    // The session started 30 minutes ago.
    const startsAt = new Date(Date.now() - 30 * MIN);
    startsAt.setUTCMinutes(startsAt.getUTCMinutes() < 30 ? 0 : 30, 0, 0);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: {
          status: "PENDING",
          expiresAt: new Date(Date.now() + 60 * MIN),
        },
      },
    );
    mockRefundPayment.mockClear();

    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      Number(request.payment!.amountPaise),
    );

    const row = await prisma.consultation.findUniqueOrThrow({
      where: { id: request.consultationId! },
      select: { status: true },
    });
    expect(row.status).toBe("EXPIRED");
    const hold = await prisma.appointmentOccurrence.findUniqueOrThrow({
      where: { id: request.occurrenceId },
      select: { isTentative: true, completionStatus: true, deletedAt: true },
    });
    expect(hold.completionStatus).toBe("CANCELLED");
    expect(hold.deletedAt).not.toBeNull();
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { id: request.payment!.id },
      select: { paymentStatus: true, description: true },
    });
    expect(payment.paymentStatus).toBe("SUCCEEDED");
    expect(payment.description).toContain("after the session started");
    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    expect(mockRefundPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: request.payment!.id,
        reason: "capture after the session started",
      }),
    );
  }, 30_000);

  it("the learner's notice for a capture after the session started commits with the capture, even when the refund throws", async () => {
    const host = await seedHost();
    const learner = await seedLearner();
    const startsAt = new Date(Date.now() - 30 * MIN);
    startsAt.setUTCMinutes(startsAt.getUTCMinutes() < 30 ? 0 : 30, 0, 0);
    const request = await seedOneToOne(
      "consultation",
      host,
      learner,
      { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
      {
        status: "APPROVED_PENDING_PAYMENT",
        bookingSource: "REQUEST_SUBMITTED",
        isTentative: true,
        payment: {
          status: "PENDING",
          expiresAt: new Date(Date.now() + 60 * MIN),
        },
      },
    );
    mockRefundPayment.mockClear();
    mockRefundPayment.mockRejectedValueOnce(new Error("gateway down"));

    await handlePaymentSuccess(
      request.payment!.paymentIntent,
      request.captureMetadata,
      Number(request.payment!.amountPaise),
    );

    expect(mockRefundPayment).toHaveBeenCalledTimes(1);
    const bells = await prisma.notificationOutbox.findMany({
      where: {
        workflowId: "appointment-cancelled",
        recipients: { has: learner.userId },
      },
      select: { payload: true },
    });
    expect(bells).toHaveLength(1);
    expect(JSON.stringify(bells[0].payload)).toContain(
      "already started when your payment arrived",
    );
    // The email is staged next to the bell; only the bell row is observed here.
  }, 30_000);

  it.each([
    ["the first session is still ahead", 20],
    ["the first session has started", -30],
  ])(
    "an approval whose pay window closed unpaid lapses on the regular pay-link sweep when %s",
    async (_label, startsInMinutes) => {
      const host = await seedHost();
      const learner = await seedLearner();
      const startsAt = new Date(Date.now() + startsInMinutes * MIN);
      startsAt.setUTCSeconds(0, 0);
      const request = await seedOneToOne(
        "consultation",
        host,
        learner,
        { startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN) },
        {
          status: "APPROVED_PENDING_PAYMENT",
          bookingSource: "REQUEST_SUBMITTED",
          isTentative: true,
          // The window closed 15 min before the first session, or earlier.
          payment: {
            status: "PENDING",
            expiresAt: new Date(
              Math.min(startsAt.getTime() - 15 * MIN, Date.now() - MIN),
            ),
          },
        },
      );

      const result = await cleanupExpiredApprovalPendingPayments();

      expect(result.errors).toEqual([]);
      const row = await prisma.consultation.findUniqueOrThrow({
        where: { id: request.consultationId! },
        select: { status: true },
      });
      expect(row.status).toBe("EXPIRED");
      const hold = await prisma.appointmentOccurrence.findUniqueOrThrow({
        where: { id: request.occurrenceId },
        select: { completionStatus: true, deletedAt: true },
      });
      expect(hold.completionStatus).toBe("CANCELLED");
      expect(hold.deletedAt).not.toBeNull();
      const payment = await prisma.payment.findUniqueOrThrow({
        where: { id: request.payment!.id },
        select: { paymentStatus: true },
      });
      expect(payment.paymentStatus).toBe("EXPIRED");
    },
    30_000,
  );
});
