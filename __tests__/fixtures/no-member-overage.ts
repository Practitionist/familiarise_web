/**
 * The delegates the earnings writer's member-overage check reads on a payment
 * that owes none: no legs (so no LICENSE leg) and no owed overage to lock.
 */
import { vi } from "vitest";
export function noMemberOverage(): object {
  return {
    paymentLeg: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => null),
    },
    overageEvent: {
      updateMany: vi.fn(async function () {
        return { count: 0 };
      }),
    },
  };
}
