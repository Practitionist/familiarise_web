/**
 * A code that stops giving the quoted total after the pricing read is refused by
 * the booking commit: the checkout answers 409 with the order's new total, no
 * payable order or booking is left, and the code's use is not spent.
 */
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import prisma from "../../../lib/prisma";
import { freezeDateAt } from "../../fixtures/frozen-date.vt";
import { currentGstRegime } from "../../../lib/payments/tax/gst-regime";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/compliance/dpdp", async () =>
  (
    await vi.importActual<typeof import("./harness-edges.vt")>(
      "./harness-edges.vt",
    )
  ).consentGrantedMock(),
);
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module.vt")>(
      "../../fixtures/noop-module.vt",
    )
  ).noopModule(),
);

import { handleCheckout } from "../../../lib/payments/checkout";
import * as paymentGateway from "../../../lib/payments/index";

const gateway = () =>
  paymentGateway as unknown as {
    createPaymentIntent: Mock;
  };

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

/** What the ₹1,000 consultation costs with no code: 18% GST is added only while registered. */
const noCodeTotalPaise = () =>
  100_000 + (currentGstRegime() === "REGISTERED" ? 18_000 : 0);

/** A published ₹1,000 consultation, a buyer, and a 10% code with all ten uses left. */
async function seedCodedCheckout() {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Coded consultation");
  const buyer = await seedBuyer();
  const code = await prisma.discountCode.create({
    data: {
      code: `OFF-${randomUUID().slice(0, 8).toUpperCase()}`,
      description: "ten percent",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      maxUses: 10,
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

const PRICE_CHANGED_WITHOUT_CODE = {
  httpStatus: 409,
  code: "DISCOUNT_PRICE_CHANGED",
  discountRemoved: true,
};

/**
 * Runs the checkout while a second connection holds the code's row with `hold`
 * in an open transaction; once the commit is seen waiting behind it, `letGo`
 * ends that transaction. Answers what the checkout threw, or "booked".
 */
async function checkoutBehindCodeRow(
  seeded: Awaited<ReturnType<typeof seedCodedCheckout>>,
  hold: string,
  letGo: (holder: Client) => Promise<unknown>,
): Promise<unknown> {
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(hold, [seeded.code.id]);
    const outcome = seeded.checkout().then(
      () => "booked",
      (refusal: unknown) => refusal,
    );
    let commitWaits = false;
    for (let polls = 0; polls < 1_500 && !commitWaits; polls += 1) {
      const blocked = await holder.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
         WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
         LIMIT 1`,
      );
      commitWaits = blocked.rows.length === 1;
      if (!commitWaits) await new Promise((wake) => setTimeout(wake, 10));
    }
    expect(commitWaits).toBe(true);
    await letGo(holder);
    return await outcome;
  } finally {
    await holder.end();
  }
}

it("a commit that waits for the code's row lock until after the code's expiry is refused, and its use is not spent", async () => {
  const seeded = await seedCodedCheckout();
  // Only the application clock is frozen; the code expires one second from it.
  freezeDateAt(new Date().toISOString());
  const expiresAt = new Date(Date.now() + 1_000);
  await prisma.discountCode.update({
    where: { id: seeded.code.id },
    data: { expiresAt },
  });

  // The holder changes nothing, so the commit's wait simply ends: two seconds on, past the expiry.
  const refusal = await checkoutBehindCodeRow(
    seeded,
    'SELECT 1 FROM "DiscountCode" WHERE id = $1 FOR NO KEY UPDATE',
    async (holder) => {
      vi.setSystemTime(expiresAt.getTime() + 1_000);
      await holder.query("ROLLBACK");
    },
  );

  expect(refusal).toMatchObject(PRICE_CHANGED_WITHOUT_CODE);
  expect(refusal).toMatchObject({ newTotalPaise: noCodeTotalPaise() });
  // Pricing read the code before its expiry, so an order was minted before the refusal.
  expect(gateway().createPaymentIntent).toHaveBeenCalledTimes(1);
  await expectNothingWritten(seeded);
}, 30_000);

it("a commit that waits behind a disable of the code is refused once the disable commits, and its use is not spent", async () => {
  const seeded = await seedCodedCheckout();

  // The committed change aborts the waiting commit; its retry reads the disabled code.
  const refusal = await checkoutBehindCodeRow(
    seeded,
    'UPDATE "DiscountCode" SET "isActive" = false WHERE id = $1',
    (holder) => holder.query("COMMIT"),
  );

  expect(refusal).toMatchObject(PRICE_CHANGED_WITHOUT_CODE);
  expect(refusal).toMatchObject({ newTotalPaise: noCodeTotalPaise() });
  expect(gateway().createPaymentIntent).toHaveBeenCalledTimes(1);
  await expectNothingWritten(seeded);
}, 30_000);
