/**
 * @vitest-environment node
 */
import { expect, it, vi } from "vitest";
import { parkUnappliedCapture } from "@/lib/payments/webhooks/unapplied-capture";

const recordSystemEvent = vi.hoisted(() =>
  vi.fn(async (_event: { message: string }) => {}),
);
vi.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: (event: { message: string }) => recordSystemEvent(event),
}));

const tx = {
  payment: {
    updateMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
  systemEvent: { findFirst: vi.fn(async () => null) },
  parkedCapture: {
    createMany: vi.fn(async function () {
      return { count: 1 };
    }),
  },
};

it.each([[""], ["US$"]])(
  "parks a capture whose currency code %j no formatter accepts, naming its minor units",
  async (currency) => {
    await parkUnappliedCapture(tx as never, {
      gatewayPaymentId: "pay_Garbled0000001",
      orderId: "order_Garbled000001",
      amount: 50_000,
      currency,
      order: { id: "payment-row-1", description: null },
    });

    expect(recordSystemEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `50000 minor units of ${JSON.stringify(currency)} captured as pay_Garbled0000001`,
        ),
      }),
    );
  },
);
