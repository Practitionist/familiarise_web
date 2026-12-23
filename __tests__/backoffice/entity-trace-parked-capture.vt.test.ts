/**
 * @vitest-environment node
 *
 * A capture no order names is traced by its gateway payment id, and a capture with more refunds than the trace
 * shows reports the cut. A parked capture keeps the currency the gateway sent, so its rows name that, never INR.
 */
import { expect, it, vi } from "vitest";
import { projectRow } from "../fixtures/prisma-projection";

const mockAt = vi.hoisted(() => new Date("2026-12-01T10:00:00.000Z"));
let mockCurrency = vi.hoisted(() => "INR");
const mockRefunds = vi.hoisted(() =>
  Array.from({ length: 51 }, (_, i) => ({
    id: `pcr_${i}`,
    gatewayRefundId: `rfnd_${i}`,
    amountMinor: 100,
    status: "FAILED",
    opsActionId: null,
    createdAt: mockAt,
    updatedAt: new Date(mockAt.getTime() + i * 1000),
  })),
);

vi.mock("../../lib/prisma", () => {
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
      findMany: async (args: Record<string, unknown>) => [
        projectRow(
          {
            id: "pc_1",
            gatewayPaymentId: "pay_Parked0000001",
            currency: mockCurrency,
            amountMinor: 50_000,
            status: "OPEN",
            closedAt: null,
            createdAt: mockAt,
            refunds: mockRefunds,
          },
          args,
        ),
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

it("names the gateway's currency on a parked capture and its refunds", async () => {
  mockCurrency = "USD";
  const trace = await readEntityTrace({
    kind: "payment",
    id: "pay_Parked0000001",
    viewer: { userId: "admin_1", role: "ADMIN", seesSystemEvents: false },
  });
  const parked = (trace?.rows ?? []).filter(
    (r) => r.source === "refund" && r.amountPaise !== null,
  );
  expect(parked.length).toBeGreaterThan(1);
  expect(new Set(parked.map((r) => r.currency))).toEqual(new Set(["USD"]));
});
