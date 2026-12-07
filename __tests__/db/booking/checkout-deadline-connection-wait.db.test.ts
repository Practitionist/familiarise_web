/**
 * A commit whose connection wait outlasts the request deadline writes nothing:
 * its callback re-checks the clock before the first statement, on every
 * attempt. A minted card order is left on an EXPIRED tombstone.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  postCheckout,
  signedInConsultationBody,
} from "./harness-checkout-route";
import { commitWrites } from "./harness-edges";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { seedWalletMember } from "./harness-overage";
import {
  liveSeatCount,
  seatCheckoutInput,
  seedSeatBuyer,
  seedWebinar,
} from "./harness-seats";

/** The request clock passes the deadline while the commit's `passAt`th attempt waits for its connection. */
const mockClock = { passAt: 0, attempts: 0, passed: false };
jest.mock("../../../lib/prisma", () => {
  const actual = jest.requireActual("../../../lib/prisma");
  const client = actual.default;
  const wrapped = new Proxy(client, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (prop !== "$transaction") return value.bind(target);
      return (...args: unknown[]) => {
        const options = args[1] as { isolationLevel?: string } | undefined;
        if (options?.isolationLevel === "Serializable") {
          mockClock.attempts += 1;
          if (mockClock.attempts === mockClock.passAt) mockClock.passed = true;
        }
        return value.apply(target, args);
      };
    },
  });
  return { ...actual, __esModule: true, default: wrapped };
});
jest.mock("../../../lib/payments/checkout/commit/payment-row", () =>
  jest.requireActual("./harness-edges").conflictingPaymentRowMock(),
);
/** The route's next request runs on the controlled clock. */
jest.mock("../../../lib/payments/checkout/request-deadline", () => {
  const actual = jest.requireActual(
    "../../../lib/payments/checkout/request-deadline",
  );
  return {
    ...actual,
    checkoutDeadline: () =>
      Object.assign(() => mockClock.passed, {
        checksUntil: Date.now() + actual.CHECKOUT_CHECKS_DEADLINE_MS,
        until: Date.now() + actual.CHECKOUT_REQUEST_DEADLINE_MS,
      }),
  };
});
jest.mock("../../../lib/payments/index", () =>
  jest.requireActual("./harness-edges").orderGatewayMock(),
);
jest.mock("../../../lib/compliance/dpdp", () =>
  jest.requireActual("./harness-edges").consentGrantedMock(),
);
jest.mock("../../../lib/novu/org-workflows", () =>
  jest.requireActual("../../fixtures/noop-module").noopModule(),
);
jest.mock("../../../lib/novu/stage-then-attempt", () =>
  jest.requireActual("./harness-edges").noFlushMock(),
);
jest.mock("../../../lib/email/render", () =>
  jest.requireActual("./harness-edges").renderedEmailMock(),
);
jest.mock("../../../lib/payments/billing/consumer-invoice", () => ({
  __esModule: true,
  mintConsumerInvoiceBestEffort: jest.fn(async () => undefined),
}));
jest.mock("../../../lib/payments/webhooks/ensure-channels", () =>
  jest.requireActual("./harness-edges").channelsEnsuredMock(),
);

import { POST as checkout } from "../../../app/api/checkout/route";
import { handleCheckout } from "../../../lib/payments/checkout";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
} from "../../../lib/payments/checkout/request-deadline";

const OLD_GSTIN = process.env.PLATFORM_GSTIN;
// Organisation rails need a GST-registered platform.
beforeAll(() => {
  process.env.PLATFORM_GSTIN = "06AAFCF1234Q1ZN";
});
afterAll(() => {
  if (OLD_GSTIN === undefined) delete process.env.PLATFORM_GSTIN;
  else process.env.PLATFORM_GSTIN = OLD_GSTIN;
});
beforeEach(() => {
  Object.assign(mockClock, { passAt: 0, attempts: 0, passed: false });
  Object.assign(commitWrites, { conflictFirst: false, written: [] });
});

const walletBalancePaise = async (billingAccountId: string) =>
  Number(
    (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: billingAccountId },
        select: { walletBalancePaise: true },
      })
    ).walletBalancePaise,
  );

it("a ₹1,500 wallet booking whose connection arrives past the deadline answers the busy retry and debits nothing; its retry books once", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Wallet consultation");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { pricePaise: BigInt(150_000) },
  });
  const buyer = await seedBuyer();
  const { orgId, billingAccountId } = await seedWalletMember(
    buyer.userId,
    1_000_000,
  );
  const body = {
    ...(await signedInConsultationBody(
      host,
      buyer,
      plan.id,
      futureAt(5, 9),
      `wallet-${randomUUID()}`,
    )),
    organizationId: orgId,
  };
  const post = () => postCheckout(checkout, body);
  const rostered = () =>
    prisma.consultation.count({
      where: { requestedById: buyer.consulteeProfileId },
    });

  mockClock.passAt = 1;
  const stopped = await post();

  expect(stopped.status).toBe(503);
  expect(await stopped.json()).toMatchObject({
    errorType: "DATABASE_BUSY",
    retryAfter: 5,
  });
  expect(mockClock.attempts).toBe(1);
  expect(await walletBalancePaise(billingAccountId)).toBe(1_000_000);
  expect(await prisma.payment.count({ where: { userId: buyer.userId } })).toBe(
    0,
  );
  expect(await rostered()).toBe(0);

  // The same key's retry, before its own deadline, books and debits once.
  mockClock.passed = false;
  const retried = await post();

  expect(retried.status).toBe(200);
  const payments = await prisma.payment.findMany({
    where: { userId: buyer.userId },
    select: {
      paymentStatus: true,
      amountPaise: true,
      clientIdempotencyKey: true,
    },
  });
  expect(payments).toHaveLength(1);
  expect(payments[0]).toMatchObject({
    paymentStatus: "SUCCEEDED",
    clientIdempotencyKey: body.clientIdempotencyKey,
  });
  expect(await walletBalancePaise(billingAccountId)).toBe(
    1_000_000 - payments[0].amountPaise,
  );
  expect(await rostered()).toBe(1);
});

it("a free seat whose connection arrives past the deadline takes no seat; its retry books once", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  const buyer = await seedSeatBuyer();
  const key = `free-seat-${randomUUID()}`;

  mockClock.passAt = 1;
  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, key),
      buyer.userId,
      false,
      "IN",
      {},
      checkoutDeadline(),
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(commitWrites.written).toEqual([]);
  expect(await prisma.payment.count({ where: { userId: buyer.userId } })).toBe(
    0,
  );
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);

  mockClock.passed = false;
  await handleCheckout(seatCheckoutInput(webinar, key), buyer.userId);

  expect(await liveSeatCount(webinar.appointmentId)).toBe(1);
  expect(
    await prisma.payment.count({
      where: { userId: buyer.userId, paymentStatus: "SUCCEEDED" },
    }),
  ).toBe(1);
});

it("a retried free-seat attempt whose connection arrives past the deadline keeps nothing either attempt wrote", async () => {
  const webinar = await seedWebinar({ capacity: 20, price: 0 });
  const buyer = await seedSeatBuyer();

  commitWrites.conflictFirst = true;
  mockClock.passAt = 2;
  await expect(
    handleCheckout(
      seatCheckoutInput(webinar, `free-seat-${randomUUID()}`),
      buyer.userId,
      false,
      "IN",
      {},
      checkoutDeadline(),
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(mockClock.attempts).toBe(2);
  expect(commitWrites.written).toHaveLength(1);
  expect(await prisma.payment.count({ where: { userId: buyer.userId } })).toBe(
    0,
  );
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);
});

it("a card commit whose connection arrives past the deadline holds nothing; its minted order is left on an EXPIRED tombstone", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Card consultation");
  const buyer = await seedBuyer();

  mockClock.passAt = 1;
  await expect(
    handleCheckout(
      consultationCheckout(plan.id, futureAt(5, 11), `card-${randomUUID()}`),
      buyer.userId,
      false,
      "IN",
      {},
      checkoutDeadline(),
    ),
  ).rejects.toBeInstanceOf(CheckoutDeadlineError);

  expect(commitWrites.written).toEqual([]);
  expect(
    await prisma.payment.findMany({
      where: { userId: buyer.userId },
      select: { paymentStatus: true, clientIdempotencyKey: true },
    }),
  ).toEqual([{ paymentStatus: "EXPIRED", clientIdempotencyKey: null }]);
  expect(
    await prisma.consultation.count({
      where: { requestedById: buyer.consulteeProfileId },
    }),
  ).toBe(0);
});
