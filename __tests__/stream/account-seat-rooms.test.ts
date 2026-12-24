// @vitest-environment node
/** The rooms of an account that lost its standing: the intents come first, and nothing here ever throws. */
import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  bookings: vi.fn(),
  intents: vi.fn(async () => ({ count: 1 })),
  seatContext: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: db.bookings, findUnique: db.seatContext },
    streamRevocationOutbox: {
      createMany: db.intents,
      updateMany: async () => ({ count: 0 }),
    },
  },
}));
vi.mock("@/lib/stream-client", () => ({ isStreamConfigured: () => true }));
vi.mock("@/lib/observability/throttled-capture", () => ({
  captureThrottled: vi.fn(),
}));

import { withExtraSessions } from "@/lib/booking/extra-sessions";
import { revokeAccountSeatRooms } from "@/lib/stream/access-revocation";

beforeEach(() => {
  vi.clearAllMocks();
  db.bookings.mockResolvedValue([{ id: "class-1" }, { id: "class-2" }]);
});

it("finds a booking and its extra sessions by the booking's own rule", () => {
  expect(withExtraSessions({ id: "class-1" })).toEqual({
    OR: [{ id: "class-1" }, { extraOf: { is: { id: "class-1" } } }],
  });
});

it("owes every booking before it drives the first", async () => {
  await revokeAccountSeatRooms("learner-1");
  expect(db.intents).toHaveBeenCalledTimes(1);
  expect(db.intents).toHaveBeenCalledWith({
    data: ["class-1", "class-2"].map((planId) =>
      expect.objectContaining({
        kind: "SEAT_ACCESS_REVOKE",
        planId,
        userId: "learner-1",
      }),
    ),
    skipDuplicates: true,
  });
  expect(db.seatContext).toHaveBeenCalledTimes(2);
});

it("leaves the drives to the sweep once the caller is out of time", async () => {
  await revokeAccountSeatRooms("learner-1", Date.now() - 1);
  expect(db.intents).toHaveBeenCalledTimes(1);
  expect(db.seatContext).not.toHaveBeenCalled();
});

it("does not throw when the bookings can't be read", async () => {
  db.bookings.mockRejectedValue(new Error("database away"));
  await expect(revokeAccountSeatRooms("learner-1")).resolves.toBeUndefined();
  expect(db.intents).not.toHaveBeenCalled();
});
