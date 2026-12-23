/**
 * Imported for its effect, ahead of the checkout pricing read: the buyer's
 * learner profile is already ensured and the slot occupancy check passes.
 */
import { vi } from "vitest";
vi.mock("../../lib/profiles/ensure-consultee-profile", () => ({
  ensureConsulteeProfile: vi.fn(async () => undefined),
}));
vi.mock("../../lib/payments/checkout/occupancy-validate", () => ({
  validateSlotAvailability: vi.fn(async () => undefined),
}));

/** `lib/prisma` whose `$transaction` runs its callback on the suite's `tx`, read when the transaction opens. */
export function prismaOnTx(currentTx: () => unknown): object {
  return {
    __esModule: true,
    default: {
      $transaction: (fn: (t: unknown) => unknown) => fn(currentTx()),
    },
  };
}
