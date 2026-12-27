/**
 * @vitest-environment node
 */

// R-5 — an unknown provider status keeps the payout as it is; it used to fall
// through to PENDING and could reopen a row the gateway had already settled.
import { expect, it, vi } from "vitest";
const mockTransaction = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    expertPayout: {
      findFirst: vi.fn(async function () {
        return { id: "po_1", earnings: [] };
      }),
    },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));
const recordSystemEvent = vi.hoisted(() =>
  vi.fn(async (_event: unknown) => undefined),
);
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    recordSystemEvent: (event: unknown) => recordSystemEvent(event),
    recordSystemEventSafe: (event: unknown) => recordSystemEvent(event),
  };
});
vi.mock("../../lib/novu/service", () => ({
  notifyPayoutFailed: vi.fn(),
  notifyPayoutProcessed: vi.fn(),
}));

import { handlePayoutWebhook } from "../../lib/payments/payouts/payout-service";

it("writes no status for a status it does not know", async () => {
  await handlePayoutWebhook(
    "RAZORPAY",
    "pout_1",
    "on_hold" as unknown as "PENDING",
  );
  expect(mockTransaction).not.toHaveBeenCalled();
  expect(recordSystemEvent).toHaveBeenCalledWith(
    expect.objectContaining({ category: "PAYOUT", severity: "WARN" }),
  );
});
