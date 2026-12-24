/**
 * @vitest-environment node
 */

/**
 * The recording-ready and recording-failed notices go to the seat holders who
 * may play the recording: a learner refunded out of the booking in full is left out.
 */

import { describe, expect, it, vi } from "vitest";
const mockSeats = vi.hoisted(() => vi.fn());
const mockPayments = vi.hoisted(() => vi.fn());
// The class's own Session 1 ran in September; its Extra 1 on 15 October.
const mockClass = vi.hoisted(() => ({
  classPlan: { lateJoinersGetPastRecordings: false },
  appointment: {
    occurrences: [
      { startsAt: new Date("2026-09-01"), completionStatus: "COMPLETED" },
    ],
  },
}));
const mockExtraSessions = vi.hoisted(() => [
  { startsAt: new Date("2026-10-15"), completionStatus: "COMPLETED" },
]);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointmentParticipant: {
      findMany: (...args: unknown[]) => mockSeats(...args),
    },
    payment: { findMany: (...args: unknown[]) => mockPayments(...args) },
    class: { findUnique: async () => mockClass },
    appointmentOccurrence: { findMany: async () => mockExtraSessions },
  },
}));

import { getEventAttendeeIds } from "../../lib/stream/recording-utils";

const seat = (userId: string, appointmentId: string) => ({
  userId,
  appointmentId,
  role: "LEARNER",
  status: "CONFIRMED",
  createdAt: new Date("2026-10-01T10:00:00.000Z"),
  holdStartedAt: null,
  payment: null,
});
const refund = (amountPaise: number, source: string | null = null) => ({
  amountPaise,
  status: "SUCCEEDED",
  metadata: source ? { source } : null,
});
const payment = (
  userId: string,
  refunds: ReturnType<typeof refund>[],
  over: { amountPaise?: number; paymentIntent?: string } = {},
) => ({
  userId,
  appointmentId: "a-1",
  amountPaise: 50_000,
  paymentIntent: "order_1",
  refunds,
  ...over,
});

describe("getEventAttendeeIds", () => {
  it("leaves out a seat holder whose payment was refunded in full", async () => {
    mockSeats.mockResolvedValue(
      ["u-refunded", "u-partial", "u-free", "u-repurchase", "u-credit"].map(
        (userId) => seat(userId, "a-1"),
      ),
    );
    mockPayments.mockResolvedValue([
      payment("u-refunded", [refund(50_000)]),
      payment("u-partial", [refund(10_000)]),
      payment("u-repurchase", [refund(50_000)]),
      payment("u-repurchase", []),
      payment("u-credit", [refund(0, "free-credit-partial")], {
        amountPaise: 0,
        paymentIntent: "free_1",
      }),
    ]);

    await expect(
      getEventAttendeeIds({ id: "a-1", webinar: { id: "w-1" } }),
    ).resolves.toEqual(["u-partial", "u-free", "u-repurchase", "u-credit"]);

    expect(mockPayments.mock.calls[0][0].where).toMatchObject({
      appointment: { webinarId: "w-1" },
      userId: {
        in: ["u-refunded", "u-partial", "u-free", "u-repurchase", "u-credit"],
      },
      paymentStatus: "SUCCEEDED",
      deletedAt: null,
    });
  });

  it("judges each seat by the payments on its own booking", async () => {
    mockSeats.mockResolvedValue([seat("u-1", "a-1"), seat("u-2", "a-2")]);
    mockPayments.mockResolvedValue([
      { ...payment("u-1", []), appointmentId: "a-other" },
      { ...payment("u-1", [refund(50_000)]), appointmentId: "a-1" },
      { ...payment("u-2", [refund(50_000)]), appointmentId: "a-1" },
    ]);

    await expect(
      getEventAttendeeIds({ id: "a-1", class: { id: "c-1" } }),
    ).resolves.toEqual(["u-2"]);
  });

  it("tells a class's learners of an extra's recording, less those who joined after the extra ran", async () => {
    mockSeats.mockResolvedValue([
      seat("u-early", "a-1"),
      {
        ...seat("u-late", "a-1"),
        createdAt: new Date("2026-10-20T10:00:00.000Z"),
      },
    ]);
    mockPayments.mockResolvedValue([
      payment("u-early", []),
      payment("u-late", []),
    ]);
    await expect(
      getEventAttendeeIds(
        { id: "extra-1", class: { id: "c-1" }, extraOf: { id: "a-1" } },
        1,
      ),
    ).resolves.toEqual(["u-early"]);
  });

  it("reads no payments when the run has no live seat", async () => {
    mockSeats.mockResolvedValue([]);
    await expect(getEventAttendeeIds({ id: "a-1" })).resolves.toEqual([]);
    expect(mockPayments).not.toHaveBeenCalled();
  });
});
