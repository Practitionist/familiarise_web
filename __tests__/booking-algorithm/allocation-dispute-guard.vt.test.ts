/**
 * @vitest-environment node
 */

/**
 * The allocator's write transaction refuses a 1:1 booking whose payment is
 * under a dispute, and places a class or a webinar whatever one seat disputes.
 */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
vi.mock("@/lib/booking/allocation/idempotency", () => ({
  findIdempotentAllocation: vi.fn(async () => null),
}));

import type { Tx } from "@/lib/prisma";
import { guardAllocationInTx } from "@/lib/booking/allocation/guards";

function txWithDispute(open: boolean) {
  const findFirst = vi.fn(async (_args: unknown) =>
    open ? { id: "dispute-1" } : null,
  );
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    dispute: { findFirst },
  } as unknown as Tx;
  return { tx, findFirst };
}

it.each(["consultation", "subscription"] as const)(
  "refuses a %s under a live dispute with DISPUTE_ACTIVE, on the transaction it was given",
  async (eventType) => {
    const { tx, findFirst } = txWithDispute(true);

    await expect(
      guardAllocationInTx(tx, eventType, "event-1", undefined, false),
    ).rejects.toMatchObject({ errorCode: "DISPUTE_ACTIVE", httpStatus: 409 });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          payment: {
            appointment: {
              [`${eventType === "subscription" ? "mentorship" : eventType}Id`]:
                "event-1",
            },
          },
        }),
      }),
    );
  },
);

it("lets a 1:1 booking with no live dispute through", async () => {
  const { tx } = txWithDispute(false);
  await expect(
    guardAllocationInTx(tx, "subscription", "event-1", undefined, false),
  ).resolves.toBeNull();
});

it.each(["webinar", "class"] as const)(
  "never asks about a dispute for a %s",
  async (eventType) => {
    const { tx, findFirst } = txWithDispute(true);
    await expect(
      guardAllocationInTx(tx, eventType, "event-1", undefined, false),
    ).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  },
);
