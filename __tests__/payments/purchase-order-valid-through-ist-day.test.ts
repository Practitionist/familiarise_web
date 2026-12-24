/** @vitest-environment node */

/**
 * A purchase order is valid through the whole of its `validUntil` day in IST.
 * The column is a DATE, which Prisma reads and writes as UTC midnight, so both
 * draws compare it with today's IST date at UTC midnight. The database tier
 * proves it on any session zone:
 * `__tests__/db/enterprise/purchase-order-valid-until.db.test.ts`.
 */
import { expect, it, vi } from "vitest";
import {
  drawCoveringPurchaseOrder,
  drawPurchaseOrder,
} from "@/lib/payments/billing/purchase-order-draw";

const input = {
  organizationId: "org-1",
  currency: "INR" as const,
  amountPaise: 10_000,
};

it.each([
  // 17:30 IST on 31 December: a PO valid until 31 December still draws.
  ["2026-12-31T12:00:00.000Z", "2026-12-31T00:00:00.000Z"],
  // 01:30 IST on 1 January: it has lapsed.
  ["2026-12-31T20:00:00.000Z", "2027-01-01T00:00:00.000Z"],
])("at %s both draws need validUntil on or after %s", async (at, day) => {
  const updateMany = vi.fn(async function (_a: unknown) {
    return { count: 1 };
  });
  const findMany = vi.fn(async (_a: unknown) => [{ id: "po-1" }]);
  const tx = { purchaseOrder: { updateMany, findMany } };
  const now = new Date(at);

  await drawPurchaseOrder(tx as never, {
    ...input,
    purchaseOrderId: "po-1",
    now,
  });
  await drawCoveringPurchaseOrder(tx as never, { ...input, now });

  const valid = {
    OR: [{ validUntil: null }, { validUntil: { gte: new Date(day) } }],
  };
  expect(updateMany.mock.calls[0][0]).toMatchObject({ where: valid });
  expect(findMany.mock.calls[0][0]).toMatchObject({ where: valid });
});
