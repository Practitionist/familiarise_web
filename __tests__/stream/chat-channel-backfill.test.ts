/**
 * @jest-environment node
 */
const mockCreateMany = jest.fn();
const mockAppointments = jest.fn();
const mockWebinarPlans = jest.fn();
const mockClassPlans = jest.fn();

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findMany: (...a: unknown[]) => mockAppointments(...a) },
    webinarPlan: { findMany: (...a: unknown[]) => mockWebinarPlans(...a) },
    classPlan: { findMany: (...a: unknown[]) => mockClassPlans(...a) },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ chatChannelDirtyMark: { createMany: mockCreateMany } }),
  },
}));

import {
  BACKFILL_BATCH,
  backfillChatChannelMarks,
} from "../../scripts/stream/backfill-chat-channel-marks";

const ids = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, "0")}`,
  }));

beforeEach(() => {
  jest.clearAllMocks();
  mockAppointments.mockResolvedValue([]);
  mockWebinarPlans.mockResolvedValue([]);
  mockClassPlans.mockResolvedValue([]);
});

it("counts by default and writes nothing", async () => {
  mockAppointments.mockResolvedValueOnce(ids("a", 3));
  mockWebinarPlans.mockResolvedValueOnce(ids("wp", 1));

  const result = await backfillChatChannelMarks({ apply: false });

  expect(result).toEqual({ apply: false, appointmentMarks: 3, planMarks: 1 });
  expect(mockCreateMany).not.toHaveBeenCalled();
});

it("writes one mark per appointment and plan, a batch at a time by id", async () => {
  mockAppointments
    .mockResolvedValueOnce(ids("a", BACKFILL_BATCH))
    .mockResolvedValueOnce(ids("b", 2));
  mockClassPlans.mockResolvedValueOnce(ids("cp", 1));

  const result = await backfillChatChannelMarks({ apply: true });

  expect(result.appointmentMarks).toBe(BACKFILL_BATCH + 2);
  expect(mockAppointments.mock.calls[1][0]).toMatchObject({
    cursor: { id: `a-${String(BACKFILL_BATCH - 1).padStart(4, "0")}` },
    skip: 1,
    orderBy: { id: "asc" },
  });
  const written = mockCreateMany.mock.calls.flatMap(
    ([args]: [{ data: { scope: string; scopeId: string }[] }]) => args.data,
  );
  expect(written).toHaveLength(BACKFILL_BATCH + 3);
  expect(written.at(-1)).toMatchObject({
    scope: "CLASS_PLAN",
    scopeId: "cp-0000",
  });
  expect(new Set(written.map((m) => m.scope))).toEqual(
    new Set(["APPOINTMENT", "CLASS_PLAN"]),
  );
});
