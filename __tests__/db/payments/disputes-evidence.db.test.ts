/** Razorpay dispute evidence on real Postgres: what a contest records, and what it refuses to touch. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET, POST } from "../../../app/api/payments/disputes/route";
import prisma from "../../../lib/prisma";
import { DISPUTED_PAISE, seedDisputedBooking } from "./harness-dispute";
import { signInAs } from "../harness-operator";

const contestDispute = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/payments/core/razorpay-disputes", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay-disputes")
  >("../../../lib/payments/core/razorpay-disputes")),
  contestDispute,
}));
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-session")>(
      "../booking/harness-session",
    )
  ).rateLimitOff(),
);
vi.mock("../../../lib/auth-server", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).authServerMock(),
);
vi.mock("next/headers", async () =>
  (
    await vi.importActual<typeof import("../harness-signed-in")>(
      "../harness-signed-in",
    )
  ).nextHeadersMock(),
);

beforeEach(() => {
  contestDispute.mockReset();
});

const contest = (disputeId: string, action: "draft" | "submit") =>
  POST(
    new NextRequest("http://localhost/api/payments/disputes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        disputeId,
        action,
        summary: "The session was held in full.",
        amountPaise: DISPUTED_PAISE,
        evidence: { proof_of_service: ["doc_abc123"] },
        reason: "database tier contest",
      }),
    }),
  );

const stored = async (id: string) => {
  const { status, evidence, evidenceSubmittedAt, amountPaise, updatedAt } =
    await prisma.dispute.findUniqueOrThrow({ where: { id } });
  return { status, evidence, evidenceSubmittedAt, amountPaise, updatedAt };
};

const audit = (targetId: string) =>
  prisma.opsActionLog.findMany({
    where: { targetKind: "Dispute", targetId },
    select: { action: true, after: true },
  });

describe("contesting a Razorpay dispute", () => {
  it("keeps a draft open, then stamps the submission and moves it under review", async () => {
    const d = await seedDisputedBooking();
    await signInAs("ADMIN");

    contestDispute.mockResolvedValueOnce({ status: "open" });
    expect((await contest(d.disputeId, "draft")).status).toBe(200);
    expect(await stored(d.disputeId)).toMatchObject({
      status: "NEEDS_RESPONSE",
      evidenceSubmittedAt: null,
      evidence: { action: "draft" },
    });

    contestDispute.mockResolvedValueOnce({ status: "under_review" });
    expect((await contest(d.disputeId, "submit")).status).toBe(200);

    expect(await stored(d.disputeId)).toMatchObject({
      status: "UNDER_REVIEW",
      evidenceSubmittedAt: expect.any(Date),
      amountPaise: DISPUTED_PAISE,
      evidence: {
        gateway: "RAZORPAY",
        action: "submit",
        amountPaise: DISPUTED_PAISE,
        documents: { proof_of_service: ["doc_abc123"] },
      },
    });
    expect(contestDispute).toHaveBeenLastCalledWith(
      d.gatewayDisputeId,
      expect.objectContaining({ action: "submit" }),
    );
    expect(await audit(d.disputeId)).toContainEqual({
      action: "dispute.submit",
      after: expect.objectContaining({
        status: "SUCCEEDED",
        localStampFailed: false,
      }),
    });
  });

  it("keeps a verdict that lands while Razorpay is answering", async () => {
    const d = await seedDisputedBooking();
    await signInAs("ADMIN");
    contestDispute.mockImplementationOnce(async () => {
      await prisma.dispute.update({
        where: { id: d.disputeId },
        data: { status: "WON" },
      });
      return { status: "under_review" };
    });

    expect((await contest(d.disputeId, "submit")).status).toBe(200);

    expect(await stored(d.disputeId)).toMatchObject({
      status: "WON",
      evidenceSubmittedAt: expect.any(Date),
      evidence: { action: "submit" },
    });
  });

  it("refuses staff, a passed deadline and another gateway before Razorpay is called", async () => {
    const open = await seedDisputedBooking();
    const late = await seedDisputedBooking({ dueAt: new Date(Date.now() - 1) });
    const stripe = await seedDisputedBooking({ paymentGateway: "STRIPE" });
    const rows = () =>
      Promise.all([open, late, stripe].map((d) => stored(d.disputeId)));
    const before = await rows();

    await signInAs("STAFF");
    expect((await contest(open.disputeId, "submit")).status).toBe(403);
    await signInAs("ADMIN");
    expect((await contest(late.disputeId, "submit")).status).toBe(410);
    expect((await contest(stripe.disputeId, "submit")).status).toBe(400);

    expect(contestDispute).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
  });
});

describe("listing disputes", () => {
  it("reads the stored amount and payer, without the email for staff", async () => {
    const d = await seedDisputedBooking();
    const list = async () => {
      const res = await GET(
        new NextRequest("http://localhost/api/payments/disputes?limit=100"),
      );
      const body = await res.json();
      return body.disputes.find(
        (row: { id: string }) => row.id === d.disputeId,
      );
    };

    await signInAs("ADMIN");
    expect(await list()).toMatchObject({
      amount: DISPUTED_PAISE,
      currency: "INR",
      payment: {
        id: d.paymentId,
        amountPaise: DISPUTED_PAISE,
        user: { email: `${d.buyer.userId}@db-tier.example.invalid` },
        appointment: { id: d.booking.appointmentId },
      },
    });

    await signInAs("STAFF");
    expect((await list()).payment.user).not.toHaveProperty("email");
  });
});
