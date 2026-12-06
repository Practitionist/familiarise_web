/**
 * @jest-environment node
 *
 * A capture no order names is traced by its gateway payment id, and a capture with more refunds than the trace
 * shows reports the cut.
 */
const mockAt = new Date("2026-12-01T10:00:00.000Z");
const mockRefunds = Array.from({ length: 51 }, (_, i) => ({
  id: `pcr_${i}`,
  gatewayRefundId: `rfnd_${i}`,
  amountMinor: 100,
  status: "FAILED",
  opsActionId: null,
  createdAt: mockAt,
  updatedAt: new Date(mockAt.getTime() + i * 1000),
}));

jest.mock("../../lib/prisma", () => {
  const empty = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    count: async () => 0,
  };
  const models: Record<string, unknown> = {
    parkedCapture: {
      ...empty,
      findUnique: async () => ({ paymentId: null }),
      findMany: async () => [
        {
          id: "pc_1",
          gatewayPaymentId: "pay_Parked0000001",
          currency: "INR",
          amountMinor: 50_000,
          status: "OPEN",
          closedAt: null,
          createdAt: mockAt,
          refunds: mockRefunds,
        },
      ],
    },
  };
  return {
    __esModule: true,
    default: new Proxy(models, {
      get: (target, prop: string) => target[prop] ?? empty,
    }),
  };
});

import { readEntityTrace, TRACE_ROW_CAP } from "@/lib/backoffice/entity-trace";

it("opens a capture no order names by its gateway payment id, keeps the trace's cap on its refunds and reports the cut", async () => {
  const trace = await readEntityTrace({
    kind: "payment",
    id: "pay_Parked0000001",
    viewer: { userId: "admin_1", role: "ADMIN", seesSystemEvents: false },
  });

  expect(trace).not.toBeNull();
  const refundRows = (trace?.rows ?? []).filter((r) =>
    r.status.startsWith("Refund to source"),
  );
  expect(refundRows).toHaveLength(TRACE_ROW_CAP);
  expect(trace?.sources.find((s) => s.source === "refund")).toMatchObject({
    truncated: true,
  });
});
