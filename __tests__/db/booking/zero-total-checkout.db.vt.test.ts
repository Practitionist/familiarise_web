/**
 * A platform code never makes a paid order free: the profitability floor caps
 * a 100% code and the rest goes through the gateway. Only a ₹0 plan takes the
 * no-gateway rail, and cancelling that booking settles with no money to move.
 */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { readActiveFeeSchedule } from "../../../lib/payments/pricing/platform-fee";
import { platformFundedCapPaise } from "../../../lib/payments/pricing/platform-funded-cap";
import { currentGstRegime } from "../../../lib/payments/tax/gst-regime";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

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
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);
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
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/stream/access-revocation", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).chatRevocationMock(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import { POST as cancel } from "../../../app/api/appointments/[appointmentId]/cancel/route";

const gateway = async () =>
  (await import("../../../lib/payments/index")) as unknown as {
    createPaymentIntent: Mock;
  };

beforeEach(() => vi.clearAllMocks());

it("a 100% platform code is capped by the floor and the rest is charged through the gateway", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Comp consultation");
  const buyer = await seedBuyer();
  const code = await prisma.discountCode.create({
    data: {
      code: `COMP-${randomUUID().slice(0, 8).toUpperCase()}`,
      description: "comp",
      discountType: "PERCENTAGE",
      percentBps: 10000,
      maxUses: 10,
    },
  });

  await handleCheckout(
    {
      ...consultationCheckout(plan.id, futureAt(6, 10), `comp-${randomUUID()}`),
      discountCode: code.code,
    },
    buyer.userId,
  );

  const payment = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId },
  });
  const cap = platformFundedCapPaise({
    listPaise: 100_000,
    platformFeeBps: (await readActiveFeeSchedule(prisma)).marketplaceBps,
    gstRegistered: currentGstRegime() === "REGISTERED",
  });
  const charged = Number(payment.amountPaise);
  expect(cap).toBeGreaterThan(0);
  expect(
    Number(payment.originalAmountPaise) -
      (charged - Number(payment.taxAmountPaise)),
  ).toBe(cap);
  expect(charged).toBeGreaterThan(0);
  expect(payment.paymentStatus).toBe("PENDING");
  expect(gateway().createPaymentIntent).toHaveBeenCalledWith(
    expect.objectContaining({ amount: charged }),
    expect.any(Number),
  );
  expect(
    (await prisma.discountCode.findUniqueOrThrow({ where: { id: code.id } }))
      .currentUses,
  ).toBe(1);
});

it("a ₹0 plan books on the no-gateway rail and cancels cleanly", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Free consultation",
      pricePaise: BigInt(0),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const buyer = await seedBuyer();

  await handleCheckout(
    consultationCheckout(plan.id, futureAt(6, 10), `free-${randomUUID()}`),
    buyer.userId,
  );

  expect(gateway().createPaymentIntent).not.toHaveBeenCalled();
  const payment = await prisma.payment.findFirstOrThrow({
    where: { userId: buyer.userId },
  });
  expect(payment.paymentStatus).toBe("SUCCEEDED");
  expect(Number(payment.amountPaise)).toBe(0);
  expect(payment.paymentIntent.startsWith("free_")).toBe(true);

  sessionUser.current = {
    id: buyer.userId,
    role: "LEARNER",
    learnerProfileId: buyer.learnerProfileId,
    expertProfileId: null,
    name: "Buyer",
  };
  const res = await cancel(
    new NextRequest(
      `http://localhost/api/appointments/${payment.appointmentId}/cancel`,
      {
        method: "POST",
        body: JSON.stringify({ reason: "SCHEDULE_CONFLICT" }),
        headers: { "Content-Type": "application/json" },
      },
    ),
    { params: Promise.resolve({ appointmentId: payment.appointmentId! }) },
  );
  expect(res.status).toBe(200);
});
