/**
 * @vitest-environment node
 */

/**
 * The pending-checkout read puts the viewer in the WHERE: another user's
 * payment never comes back, and the select names only rendered columns.
 */

import { expect, it, vi } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

type Where = { id: string; userId: string };
const getUserCreditsMock = vi.hoisted(() =>
  vi.fn(async function () {
    return { totalAvailable: 0 };
  }),
);
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
  getUserCredits: () => getUserCreditsMock(),
}));

const makeRow = vi.hoisted(() => (overrides: Record<string, unknown>) => ({
  id: "pay-owner",
  userId: "user-owner",
  paymentStatus: "PENDING",
  amountPaise: 11800,
  originalAmountPaise: 10000,
  taxAmountPaise: 1800,
  currency: "INR",
  platformFeeBps: 2000,
  hostOrganizationId: null,
  welcomeDiscountPaise: null,
  expiresAt: null,
  appointmentId: "apt-1",
  discountCode: null,
  creditUsages: [],
  legs: [],
  user: { id: "user-owner", learnerProfile: { id: "ce-owner" } },
  appointment: null,
  ...overrides,
}));

const ROWS: Array<Record<string, unknown>> = vi.hoisted(() => [
  makeRow({}),
  makeRow({
    id: "pay-single-use-coupon",
    amountPaise: 10620,
    taxAmountPaise: 1620,
    appointmentId: "apt-2",
    discountCode: {
      code: "SOLO20",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      amountPaise: null,
      maxDiscountPaise: null,
      isActive: true,
      expiresAt: null,
      maxUses: 1,
      currentUses: 1,
    },
  }),
  makeRow({
    id: "pay-exhausted-coupon",
    amountPaise: 10620,
    taxAmountPaise: 1620,
    appointmentId: "apt-3",
    discountCode: {
      code: "OVERBOOKED",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      amountPaise: null,
      maxDiscountPaise: null,
      isActive: true,
      expiresAt: null,
      maxUses: 1,
      currentUses: 2,
    },
  }),
  makeRow({
    id: "pay-held-credits",
    amountPaise: 6800,
    appointmentId: "apt-4",
    creditUsages: [
      { amountPaise: 5000, credit: { state: "VESTED", expiresAt: null } },
    ],
    legs: [{ amountPaise: 5000 }],
  }),
  makeRow({
    id: "pay-expired-credits",
    amountPaise: 6800,
    appointmentId: "apt-5",
    creditUsages: [
      {
        amountPaise: 5000,
        credit: {
          state: "VESTED",
          expiresAt: new Date("2020-01-01T00:00:00Z"),
        },
      },
    ],
    legs: [{ amountPaise: 5000 }],
  }),
]);

const findFirst = vi.hoisted(() =>
  vi.fn(async ({ where }: { where: Where }) => {
    return (
      ROWS.find((r) => r.id === where.id && r.userId === where.userId) ?? null
    );
  }),
);

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { payment: { findFirst: (arg: never) => findFirst(arg) } },
}));

import { readPendingCheckout } from "@/lib/data/pending-checkout";

it("returns the viewer's own charge with a derived breakdown", async () => {
  const out = await readPendingCheckout({
    paymentId: "pay-owner",
    viewerUserId: "user-owner",
  });
  expect(out).toMatchObject({
    paymentId: "pay-owner",
    basePaise: 10000,
    taxPaise: 1800,
    totalPaise: 11800,
    discountPaise: 0,
    creditsPaise: 0,
    currentTotalPaise: 11800,
    quoteStaleReason: null,
    learnerProfileId: "ce-owner",
  });
});

it("does not self-exhaust a single-use coupon reserved on the current PENDING payment", async () => {
  const out = await readPendingCheckout({
    paymentId: "pay-single-use-coupon",
    viewerUserId: "user-owner",
  });
  expect(out).toMatchObject({
    paymentId: "pay-single-use-coupon",
    discountCode: "SOLO20",
    totalPaise: 10620,
    currentTotalPaise: 10620,
    quoteStaleReason: null,
  });
});

it("flags COUPON_EXHAUSTED when other checkouts exceeded maxUses", async () => {
  const out = await readPendingCheckout({
    paymentId: "pay-exhausted-coupon",
    viewerUserId: "user-owner",
  });
  expect(out).toMatchObject({
    paymentId: "pay-exhausted-coupon",
    quoteStaleReason: "COUPON_EXHAUSTED",
    currentTotalPaise: 11800,
  });
});

it("does not flag CREDITS_SHORT when credits are held in valid VESTED creditUsages even if remaining wallet is zero", async () => {
  getUserCreditsMock.mockResolvedValueOnce({ totalAvailable: 0 });
  const out = await readPendingCheckout({
    paymentId: "pay-held-credits",
    viewerUserId: "user-owner",
  });
  expect(out).toMatchObject({
    paymentId: "pay-held-credits",
    creditsPaise: 5000,
    quoteStaleReason: null,
  });
  expect(getUserCreditsMock).not.toHaveBeenCalled();
});

it("flags CREDITS_SHORT when held credits expired and wallet balance cannot cover the shortfall", async () => {
  getUserCreditsMock.mockResolvedValueOnce({ totalAvailable: 1000 });
  const out = await readPendingCheckout({
    paymentId: "pay-expired-credits",
    viewerUserId: "user-owner",
  });
  expect(out).toMatchObject({
    paymentId: "pay-expired-credits",
    creditsPaise: 5000,
    quoteStaleReason: "CREDITS_SHORT",
  });
});

it("never returns another user's payment", async () => {
  const out = await readPendingCheckout({
    paymentId: "pay-owner",
    viewerUserId: "user-intruder",
  });
  expect(out).toBeNull();
  const call = findFirst.mock.calls.at(-1)?.[0] as unknown as {
    where: { userId: string };
    select: Record<string, unknown>;
  };
  expect(call.where.userId).toBe("user-intruder");
  expect(call.select).not.toHaveProperty("paymentIntent");
  expect(call.select).not.toHaveProperty("gatewayPaymentId");
});

// Priced and invoiced as a GST-registered platform.
runAsRegisteredPlatform();
