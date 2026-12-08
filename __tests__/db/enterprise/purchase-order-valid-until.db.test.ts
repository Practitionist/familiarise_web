/**
 * A purchase order valid until 31 December draws through the whole of that IST
 * day and lapses at 00:00 IST on 1 January, whether `validUntil` is a plain
 * timestamp (today) or a DATE (after the cutover), on any session zone.
 */
import { randomUUID } from "node:crypto";

import { drawCoveringPurchaseOrder } from "../../../lib/payments/billing/purchase-order-draw";
import { inRolledBackTransaction, toDate } from "../rollback-harness";

const LAST_EVENING = new Date("2026-12-31T12:00:00.000Z"); // 17:30 IST, 31 December
const NEXT_MORNING = new Date("2026-12-31T20:00:00.000Z"); // 01:30 IST, 1 January

async function drawsAt(zone: string, column: "plain" | "date") {
  return inRolledBackTransaction(async (tx) => {
    if (column === "date") {
      await tx.$executeRawUnsafe(toDate("PurchaseOrder", "validUntil"));
    }
    const org = await tx.organization.create({
      data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
      select: { id: true },
    });
    const po = await tx.purchaseOrder.create({
      data: {
        organizationId: org.id,
        poNumber: `PO-${randomUUID()}`,
        poDate: new Date("2026-12-01T00:00:00.000Z"),
        validUntil: new Date("2026-12-31T00:00:00.000Z"),
        totalAmountPaise: 100_000,
        remainingAmountPaise: 100_000,
      },
      select: { id: true },
    });
    await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
    const draw = (now: Date) =>
      drawCoveringPurchaseOrder(tx, {
        organizationId: org.id,
        currency: "INR",
        amountPaise: 1_000,
        now,
      });
    return {
      lastEvening: (await draw(LAST_EVENING)) === po.id,
      nextMorning: (await draw(NEXT_MORNING)) === po.id,
    };
  });
}

describe("drawCoveringPurchaseOrder", () => {
  it.each([
    ["UTC", "plain"],
    ["UTC", "date"],
    ["Asia/Kolkata", "plain"],
    ["Asia/Kolkata", "date"],
  ] as const)(
    "draws through the last IST day on a %s session with a %s validUntil",
    async (zone, column) => {
      expect(await drawsAt(zone, column)).toEqual({
        lastEvening: true,
        nextMorning: false,
      });
    },
  );
});
