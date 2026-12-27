/**
 * @vitest-environment node
 */
import { beforeEach, expect, it, vi } from "vitest";
const mockCreateMany = vi.hoisted(() => vi.fn());
const mockAppointments = vi.hoisted(() => vi.fn());
const mockWebinarPlans = vi.hoisted(() => vi.fn());
const mockClassPlans = vi.hoisted(() => vi.fn());

const mockLedger = vi.hoisted(() => vi.fn());
const mockQueryChannels = vi.hoisted(() => vi.fn());
const mockDeleteChannels = vi.hoisted(() => vi.fn());

vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: () => ({
    queryChannels: (...a: unknown[]) => mockQueryChannels(...a),
    deleteChannels: (...a: unknown[]) => mockDeleteChannels(...a),
  }),
  withStreamCircuitBreaker: <T>(fn: () => Promise<T>) => fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    chatChannel: { findMany: (...a: unknown[]) => mockLedger(...a) },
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
  listUnmanagedChannels,
} from "../../scripts/backfill/backfill-chat-channel-marks";

const ids = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${String(i).padStart(4, "0")}`,
  }));

beforeEach(() => {
  vi.clearAllMocks();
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
  const written = (
    mockCreateMany.mock.calls as [
      { data: { scope: string; scopeId: string }[] },
    ][]
  ).flatMap(([args]) => args.data);
  expect(written).toHaveLength(BACKFILL_BATCH + 3);
  expect(written.at(-1)).toMatchObject({
    scope: "CLASS_PLAN",
    scopeId: "cp-0000",
  });
  expect(new Set(written.map((m) => m.scope))).toEqual(
    new Set(["APPOINTMENT", "CLASS_PLAN"]),
  );
});

it("lists managed Stream channels with no ledger row, paging by creation time, and writes nothing", async () => {
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString();
  const channel = (cid: string, n: number) => ({
    cid,
    id: cid.split(":")[1],
    data: { created_at: at(n) },
  });
  const firstPage = [
    channel("messaging:dm-a-b", 1),
    channel("messaging:custom-room", 2),
    ...Array.from({ length: 28 }, (_, i) =>
      channel(`messaging:dm-x-${i}`, 3 + i),
    ),
  ];
  mockQueryChannels.mockImplementation(
    async (filter: { type: string; created_at?: { $gte: string } }) => {
      if (filter.type === "team") return [channel("team:webinar-w1", 1)];
      return filter.created_at ? [firstPage[29]] : firstPage;
    },
  );
  mockLedger.mockImplementation(
    async (q: { where: { streamChannelId: { in: string[] } } }) =>
      q.where.streamChannelId.in
        .filter((id) => id.startsWith("dm-x-"))
        .map((streamChannelId) => ({ streamChannelId })),
  );

  const unmanaged = await listUnmanagedChannels();

  expect(unmanaged).toEqual(["messaging:dm-a-b", "team:webinar-w1"]);
  expect(mockQueryChannels).toHaveBeenCalledWith(
    { type: "messaging", created_at: { $gte: at(30) } },
    [{ created_at: 1 }],
    expect.objectContaining({ limit: 30, state: false }),
  );
  expect(mockDeleteChannels).not.toHaveBeenCalled();
  expect(mockCreateMany).not.toHaveBeenCalled();
});
