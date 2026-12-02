/**
 * On a rail with no gateway order, a commit whose connection wait outlasts the
 * request deadline writes nothing: its callback re-checks the clock before the
 * first statement, on every attempt. A minted order still commits.
 */
import "./harness-cancel-route";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, seedHost } from "./harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "./harness-host";
import { sessionUser } from "./harness-session";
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
/** The commit's first attempt loses a write conflict after writing its payment row. */
const mockConflict = { first: false, written: [] as string[] };
jest.mock("../../../lib/payments/checkout/commit/payment-row", () => {
  const actual = jest.requireActual(
    "../../../lib/payments/checkout/commit/payment-row",
  );
  return {
    ...actual,
    writeCheckoutPayment: async (...args: unknown[]) => {
      const row = await actual.writeCheckoutPayment(...args);
      mockConflict.written.push(row.id);
      if (mockConflict.first && mockConflict.written.length === 1) {
        const { Prisma: P } = jest.requireActual("@prisma/client");
        throw new P.PrismaClientKnownRequestError("serialization failure", {
          code: "P2034",
          clientVersion: "test",
        });
      }
      return row;
    },
  };
});
/** The route's next request runs on the controlled clock. */
jest.mock("../../../lib/payments/checkout/request-deadline", () => {
  const actual = jest.requireActual(
    "../../../lib/payments/checkout/request-deadline",
  );
  return {
    ...actual,
    checkoutDeadline: () =>
      Object.assign(() => mockClock.passed, {
        until: Date.now() + actual.CHECKOUT_PRE_COMMIT_DEADLINE_MS,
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
jest.mock("../../../lib/payments/webhooks/ensure-channels", () => ({
  __esModule: true,
  ensureChannelsForAppointment: jest.fn(async () => ({ ensured: true })),
}));

import { POST as checkout } from "../../../app/api/checkout/route";
import { handleCheckout } from "../../../lib/payments/checkout";
import {
  checkoutDeadline,
  CheckoutDeadlineError,
} from "../../../lib/payments/checkout/request-deadline";

const DAY_MS = 86_400_000;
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
  Object.assign(mockConflict, { first: false, written: [] });
});

/** An ACTIVE wallet-funded organisation holding `balancePaise`, whose member's credit pool covers consultations. */
async function seedWalletMember(userId: string, balancePaise: number) {
  const org = await prisma.organization.create({
    data: {
      name: "Wallet org",
      slug: `wallet-${randomUUID()}`,
      status: "ACTIVE",
    },
  });
  const account = await prisma.billingAccount.create({
    data: {
      ownerOrgId: org.id,
      billingEmail: `${randomUUID()}@db-tier.example.invalid`,
      fundingSource: "WALLET",
      walletBalance: BigInt(balancePaise),
    },
  });
  await prisma.organization.update({
    where: { id: org.id },
    data: { billingAccountId: account.id },
  });
  const contract = await prisma.contract.create({
    data: {
      organizationId: org.id,
      billingAccountId: account.id,
      status: "ACTIVE",
      effectiveFrom: new Date(Date.now() - DAY_MS),
    },
  });
  const program = await prisma.program.create({
    data: {
      contractId: contract.id,
      type: "CREDIT_POOL",
      name: "Pool",
      coveredPlanTypes: ["CONSULTATION"],
      creditPoolConfig: {
        create: { cycle: "MONTHLY", creditBudgetPerCycle: 100_000 },
      },
    },
  });
  const membership = await prisma.membership.create({
    data: { userId, organizationId: org.id, role: "LEARNER" },
  });
  await prisma.programAssignment.create({
    data: {
      programId: program.id,
      membershipId: membership.id,
      periodStart: new Date(Date.now() - DAY_MS),
      periodEnd: new Date(Date.now() + 30 * DAY_MS),
    },
  });
  return { orgId: org.id, billingAccountId: account.id };
}

const walletBalance = async (billingAccountId: string) =>
  Number(
    (
      await prisma.billingAccount.findUniqueOrThrow({
        where: { id: billingAccountId },
        select: { walletBalance: true },
      })
    ).walletBalance,
  );

it("a ₹1,500 wallet booking whose connection arrives past the deadline answers the busy retry and debits nothing; its retry books once", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Wallet consultation");
  await prisma.consultationPlan.update({
    where: { id: plan.id },
    data: { price: BigInt(150_000) },
  });
  const buyer = await seedBuyer();
  const { orgId, billingAccountId } = await seedWalletMember(
    buyer.userId,
    1_000_000,
  );
  sessionUser.current = {
    id: buyer.userId,
    role: "CONSULTEE",
    consulteeProfileId: buyer.consulteeProfileId,
    consultantProfileId: null,
    name: "Buyer",
  };
  const published = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { consultantProfileId: host.consultantProfileId },
    select: { id: true },
  });
  const body = {
    ...consultationCheckout(plan.id, futureAt(5, 9), `wallet-${randomUUID()}`),
    availabilityWindowCustomId: published.id,
    organizationId: orgId,
  };
  const post = () =>
    checkout(
      new NextRequest("http://localhost/api/checkout", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      }),
    );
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
  expect(await walletBalance(billingAccountId)).toBe(1_000_000);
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
    select: { paymentStatus: true, amount: true, clientIdempotencyKey: true },
  });
  expect(payments).toHaveLength(1);
  expect(payments[0]).toMatchObject({
    paymentStatus: "SUCCEEDED",
    clientIdempotencyKey: body.clientIdempotencyKey,
  });
  expect(await walletBalance(billingAccountId)).toBe(
    1_000_000 - payments[0].amount,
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

  expect(mockConflict.written).toEqual([]);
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

  mockConflict.first = true;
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
  expect(mockConflict.written).toHaveLength(1);
  expect(await prisma.payment.count({ where: { userId: buyer.userId } })).toBe(
    0,
  );
  expect(await liveSeatCount(webinar.appointmentId)).toBe(0);
});

it("a card order minted before the deadline is still committed when its connection arrives after it", async () => {
  const host = await seedHost();
  await publishEveryHour(host);
  const plan = await seedConsultationPlan(host, "Card consultation");
  const buyer = await seedBuyer();

  mockClock.passAt = 1;
  const result = await handleCheckout(
    consultationCheckout(plan.id, futureAt(5, 11), `card-${randomUUID()}`),
    buyer.userId,
    false,
    "IN",
    {},
    checkoutDeadline(),
  );

  expect(mockClock.passed).toBe(true);
  const [committed] = await prisma.payment.findMany({
    where: { userId: buyer.userId },
    select: { paymentIntent: true, paymentStatus: true },
  });
  expect(committed).toEqual({
    paymentIntent: result.paymentIntent?.id,
    paymentStatus: "PENDING",
  });
});
