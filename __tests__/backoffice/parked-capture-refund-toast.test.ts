/**
 * @vitest-environment node
 *
 * The refund-to-source toast names what the server asked the gateway for, not the amount the row showed.
 */
import { expect, it } from "vitest";
import { refundSentToast } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";

it("names the amount and currency the server refunded", () => {
  expect(
    refundSentToast({
      result: { amountMinor: 40_000, currency: "INR", refundStatus: "PENDING" },
    }),
  ).toBe("Refund of ₹400.00 sent to the gateway");
  expect(
    refundSentToast({ result: { amountMinor: 600, currency: "USD" } }),
  ).toBe("Refund of USD 6.00 sent to the gateway");
});

it("says so when the capture was already refunded", () => {
  expect(refundSentToast({ result: { captureStatus: "REFUNDED" } })).toBe(
    "This capture is already refunded",
  );
});
