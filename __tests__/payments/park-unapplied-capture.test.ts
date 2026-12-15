/**
 * @jest-environment node
 */
import { parkUnappliedCapture } from "@/lib/payments/webhooks/unapplied-capture";

const recordSystemEvent = jest.fn(async (_event: { message: string }) => {});
jest.mock("@/lib/enterprise/system-events", () => ({
  recordSystemEvent: (event: { message: string }) => recordSystemEvent(event),
}));

const tx = {
  payment: { updateMany: jest.fn(async () => ({ count: 1 })) },
  systemEvent: { findFirst: jest.fn(async () => null) },
  parkedCapture: { createMany: jest.fn(async () => ({ count: 1 })) },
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
