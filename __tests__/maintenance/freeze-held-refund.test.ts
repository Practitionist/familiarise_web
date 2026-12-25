/**
 * @vitest-environment node
 */

/**
 * The maintenance freeze ends a booking even when another door's refund already
 * holds one of its payments. That payment is recorded and its earnings held for
 * a hand top-up; only the markers the freeze owns are queued for the retry sweep.
 */

import { beforeEach, expect, it, vi } from "vitest";
const mockRecordSystemEvent = vi.hoisted(() => vi.fn(async () => undefined));
const mockPlaceHolds = vi.hoisted(() => vi.fn(async () => ["placed"]));

vi.mock("../../lib/enterprise/system-events", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/enterprise/system-events")
  >("../../lib/enterprise/system-events")),
  recordSystemEvent: (...a: unknown[]) => mockRecordSystemEvent(...(a as [])),
}));
vi.mock("../../lib/payments/payouts/earnings-holds", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/payouts/earnings-holds")
  >("../../lib/payments/payouts/earnings-holds")),
  placeHoldPerEarning: (...a: unknown[]) => mockPlaceHolds(...(a as [])),
}));
vi.mock("../../lib/payments/operations/booking-refund", () => ({
  refundBookingPayment: vi.fn(),
}));

import { stampFreezeRefunds } from "@/actions/maintenance/freeze-appointments";
import type { Tx } from "@/lib/prisma";

const HELD_KEY = "occ:occ-1:pay:pay-held";

function txDouble(stamped: number) {
  return {
    $executeRaw: vi.fn(async () => stamped),
    payment: {
      findMany: vi.fn(async () => [
        { id: "pay-held", refundOwedKey: HELD_KEY, refundOwedPaise: 1_000 },
      ]),
      findUnique: vi.fn(async function () {
        return {
          amountPaise: 50_000,
          refunds: [],
          disputes: [],
        };
      }),
    },
    systemEvent: { findFirst: vi.fn(async () => null) },
    refund: { findFirst: vi.fn(async () => null) },
    expertEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: vi.fn(async () => [{ id: "ce-1", paymentId: "pay-held" }]),
    },
    organizationEarnings: {
      updateMany: async () => ({ count: 0 }),
      findMany: vi.fn(async () => []),
    },
  } as unknown as Tx;
}

const payments = [
  { id: "pay-free", paymentStatus: "SUCCEEDED" as const, deletedAt: null },
  { id: "pay-held", paymentStatus: "SUCCEEDED" as const, deletedAt: null },
];

beforeEach(() => vi.clearAllMocks());

it("queues only the freeze's own markers and holds the payment another door's refund holds", async () => {
  const queued = await stampFreezeRefunds(txDouble(1), "apt-1", payments);
  expect(queued.map((m) => m.paymentId)).toEqual(["pay-free"]);
  expect(mockRecordSystemEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      correlationId: "owed-already-held:pay-held:freeze:apt-1:pay-held",
      strict: true,
      // A full-balance freeze owes what the holding ₹10 leaves of ₹500.
      context: expect.objectContaining({ owedPaise: 49_000 }),
    }),
  );
  expect(mockPlaceHolds).toHaveBeenCalledWith(
    expect.anything(),
    "expert",
    new Map([
      [
        "ce-1",
        expect.objectContaining({
          sourceRef: "owed-already-held:pay-held:freeze:apt-1:pay-held",
        }),
      ],
    ]),
    "OPERATOR",
  );
});

it("a freeze that owns every marker records nothing and holds nothing", async () => {
  const queued = await stampFreezeRefunds(txDouble(2), "apt-1", payments);
  expect(queued).toHaveLength(2);
  expect(mockRecordSystemEvent).not.toHaveBeenCalled();
  expect(mockPlaceHolds).not.toHaveBeenCalled();
});
