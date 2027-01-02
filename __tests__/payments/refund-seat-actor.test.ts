import { beforeEach, describe, expect, it, vi } from "vitest";

const mockStampSeat = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => 1));
const mockEndExtras = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => undefined),
);
const mockEndBooking = vi.hoisted(() =>
  vi.fn(async (..._a: unknown[]) => false),
);
vi.mock("@/lib/booking/participants", () => ({
  transitionParticipant: (...a: unknown[]) => mockStampSeat(...a),
}));
vi.mock("@/lib/booking/extra-session-seats", () => ({
  syncExtraSeats: async () => undefined,
}));
vi.mock("@/lib/booking/extra-session-end", () => ({
  endExtrasOfPaidBackPlan: (...a: unknown[]) => mockEndExtras(...a),
}));
vi.mock("@/lib/booking/paid-back-booking-end", () => ({
  endPaidBackBooking: (...a: unknown[]) => mockEndBooking(...a),
}));
vi.mock("@/lib/stream/revocation-intents", () => ({
  persistRefundRevocationInTx: async () => null,
}));

import {
  seatIntentOf,
  settleRefundSeatTx,
} from "@/lib/payments/operations/refund-seat";
import type { Tx } from "@/lib/prisma";

const STAFF = "01938a4e-0000-7000-8000-000000000001";
const REMOVED = "01938a4e-0000-7000-8000-000000000002";

/** A SUCCEEDED full refund on a booked payment, its row's metadata as given; only `STAFF` has an account. */
function fakeTx(metadata: Record<string, unknown>) {
  const findUser = vi.fn(async ({ where }: { where: { id: string } }) =>
    where.id === STAFF ? { id: STAFF } : null,
  );
  const tx = {
    refund: {
      findUnique: async () => ({
        status: "SUCCEEDED",
        paymentId: "pay-1",
        metadata: { seatIntent: seatIntentOf({}), ...metadata },
        endsSeat: null,
        payment: {
          amountPaise: 10_000,
          userId: "buyer-1",
          appointmentId: "appt-1",
          refunds: [{ amountPaise: 10_000, status: "SUCCEEDED" }],
          disputes: [],
        },
      }),
      updateMany: async () => ({ count: 1 }),
    },
    user: { findUnique: findUser },
  };
  return { tx: tx as unknown as Tx, findUser };
}

const seatHistoryActor = () => {
  const [, , , note] = mockStampSeat.mock.calls[0] ?? [];
  return (note as { history: { actorUserId: string | null } }).history
    .actorUserId;
};
const endingActor = (mock: { mock: { calls: unknown[][] } }) =>
  (mock.mock.calls[0]?.[2] as { actorUserId: string | null }).actorUserId;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("who a seat ended by a later-settling refund is recorded against", () => {
  it("is the person the refund row says asked for it, when the settle names no one", async () => {
    const { tx } = fakeTx({ initiatedByUserId: STAFF });
    await expect(settleRefundSeatTx(tx, "r-1")).resolves.toMatchObject({
      endsSeat: true,
    });
    expect(seatHistoryActor()).toBe(STAFF);
    expect(endingActor(mockEndExtras)).toBe(STAFF);
    expect(endingActor(mockEndBooking)).toBe(STAFF);
  });

  it.each<[string, string | null]>([
    ["another person", STAFF],
    ["no one", null],
  ])(
    "is the actor the settle names, %s included, without reading the stored one",
    async (_case, given) => {
      const { tx, findUser } = fakeTx({ initiatedByUserId: REMOVED });
      await settleRefundSeatTx(tx, "r-1", { actorUserId: given });
      expect(seatHistoryActor()).toBe(given);
      expect(endingActor(mockEndBooking)).toBe(given);
      expect(findUser).not.toHaveBeenCalled();
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["a row with no initiator", {}],
    [
      "a row whose initiator is null (a sweep or the dashboard)",
      { initiatedByUserId: null },
    ],
    ["a row whose initiator is not an id", { initiatedByUserId: "ops" }],
  ])("is no one on %s", async (_case, metadata) => {
    const { tx, findUser } = fakeTx(metadata);
    await settleRefundSeatTx(tx, "r-1");
    expect(seatHistoryActor()).toBeNull();
    expect(findUser).not.toHaveBeenCalled();
  });

  it("is no one, and the settle still commits, once the initiator's account was removed", async () => {
    const { tx } = fakeTx({ initiatedByUserId: REMOVED });
    await expect(settleRefundSeatTx(tx, "r-1")).resolves.toMatchObject({
      endsSeat: true,
    });
    expect(seatHistoryActor()).toBeNull();
    expect(endingActor(mockEndBooking)).toBeNull();
  });

  it("reads no account when the refund keeps the seat", async () => {
    const { tx, findUser } = fakeTx({
      initiatedByUserId: STAFF,
      seatIntent: seatIntentOf({ keepSeat: true }),
    });
    await expect(settleRefundSeatTx(tx, "r-1")).resolves.toMatchObject({
      endsSeat: false,
    });
    expect(findUser).not.toHaveBeenCalled();
    expect(mockStampSeat).not.toHaveBeenCalled();
  });
});
