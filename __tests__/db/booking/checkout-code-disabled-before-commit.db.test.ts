/**
 * A code disabled after the pricing read is refused by the booking commit: the
 * checkout answers 409, no payable order or booking is left, and the code's use
 * is not spent.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

jest.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: jest.fn(async () => ({
    id: `order_${randomUUID()}`,
    client_secret: null,
  })),
  cancelPaymentIntent: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn(async () => true),
}));
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";

const gateway = () =>
  jest.requireMock("../../../lib/payments/index") as {
    createPaymentIntent: jest.Mock;
  };

beforeEach(() => jest.clearAllMocks());

it("a code disabled by another transaction after pricing is refused at the commit and its use is not spent", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Coded consultation");
  const buyer = await seedBuyer();
  const code = await prisma.discountCode.create({
    data: {
      code: `OFF-${randomUUID().slice(0, 8).toUpperCase()}`,
      description: "ten percent",
      discountType: "PERCENTAGE",
      discountValue: 10,
      maxUses: 10,
    },
  });
  // The gateway order is minted between the pricing read and the commit.
  const mintedOrderId = `order_${randomUUID()}`;
  gateway().createPaymentIntent.mockImplementationOnce(async () => {
    await prisma.discountCode.update({
      where: { id: code.id },
      data: { isActive: false },
    });
    return { id: mintedOrderId, client_secret: null };
  });

  await expect(
    handleCheckout(
      {
        ...consultationCheckout(
          plan.id,
          futureAt(6, 10),
          `disabled-${randomUUID()}`,
        ),
        discountCode: code.code,
      },
      buyer.userId,
    ),
  ).rejects.toMatchObject({ httpStatus: 409, code: "DISCOUNT_NOT_APPLICABLE" });

  // Pricing accepted the code, so the refusal came after the order was minted.
  expect(gateway().createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(
    await prisma.payment.count({
      where: {
        userId: buyer.userId,
        paymentStatus: { in: ["PENDING", "SUCCEEDED"] },
      },
    }),
  ).toBe(0);
  expect(
    await prisma.payment.count({ where: { discountCodeId: code.id } }),
  ).toBe(0);
  expect(
    await prisma.consultation.count({
      where: { consultationPlanId: plan.id },
    }),
  ).toBe(0);
  // The minted order is retired as an EXPIRED tombstone that carries no code.
  const tombstone = await prisma.payment.findFirstOrThrow({
    where: { paymentIntent: mintedOrderId },
    select: { paymentStatus: true, discountCodeId: true },
  });
  expect(tombstone.paymentStatus).toBe("EXPIRED");
  expect(tombstone.discountCodeId).toBeNull();
  const codeAfter = await prisma.discountCode.findUniqueOrThrow({
    where: { id: code.id },
    select: { isActive: true, currentUses: true },
  });
  expect(codeAfter.isActive).toBe(false);
  expect(codeAfter.currentUses).toBe(0);
});
