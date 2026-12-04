/**
 * A code that stops giving the quoted total after the pricing read is refused by
 * the booking commit: the checkout answers 409 with the order's new total, no
 * payable order or booking is left, and the code's use is not spent.
 */
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { currentGstRegime } from "../../../lib/payments/tax/gst-regime";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/novu", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";

const gateway = () =>
  jest.requireMock("../../../lib/payments/index") as {
    createPaymentIntent: jest.Mock;
  };

beforeEach(() => jest.clearAllMocks());

/** What the ₹1,000 consultation costs with no code: 18% GST is added only while registered. */
const noCodeTotalPaise = () =>
  100_000 + (currentGstRegime() === "REGISTERED" ? 18_000 : 0);

/** A published ₹1,000 consultation, a buyer, and a 10% code with all ten uses left. */
async function seedCodedCheckout(expiresAt: Date | null = null) {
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
      expiresAt,
    },
  });
  const checkout = () =>
    handleCheckout(
      {
        ...consultationCheckout(
          plan.id,
          futureAt(6, 10),
          `coded-${randomUUID()}`,
        ),
        discountCode: code.code,
      },
      buyer.userId,
    );
  return { plan, buyer, code, checkout };
}

/** Nothing payable or booked is left for the buyer, and the code kept every use. */
async function expectNothingWritten(
  seeded: Awaited<ReturnType<typeof seedCodedCheckout>>,
) {
  const { plan, buyer, code } = seeded;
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
  const codeAfter = await prisma.discountCode.findUniqueOrThrow({
    where: { id: code.id },
    select: { currentUses: true },
  });
  expect(codeAfter.currentUses).toBe(0);
}

it("a code disabled by another transaction after pricing is refused at the commit with the full price, and its use is not spent", async () => {
  const seeded = await seedCodedCheckout();
  const { code } = seeded;
  // The gateway order is minted between the pricing read and the commit.
  const mintedOrderId = `order_${randomUUID()}`;
  gateway().createPaymentIntent.mockImplementationOnce(async () => {
    await prisma.discountCode.update({
      where: { id: code.id },
      data: { isActive: false },
    });
    return { id: mintedOrderId, client_secret: null };
  });

  await expect(seeded.checkout()).rejects.toMatchObject({
    httpStatus: 409,
    code: "DISCOUNT_PRICE_CHANGED",
    newTotalPaise: noCodeTotalPaise(),
    discountRemoved: true,
  });

  // Pricing accepted the code, so the refusal came after the order was minted.
  expect(gateway().createPaymentIntent).toHaveBeenCalledTimes(1);
  await expectNothingWritten(seeded);
  // The minted order is retired as an EXPIRED tombstone that carries no code.
  const tombstone = await prisma.payment.findFirstOrThrow({
    where: { paymentIntent: mintedOrderId },
    select: { paymentStatus: true, discountCodeId: true },
  });
  expect(tombstone.paymentStatus).toBe("EXPIRED");
  expect(tombstone.discountCodeId).toBeNull();
});
