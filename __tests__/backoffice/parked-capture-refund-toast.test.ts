/**
 * @jest-environment node
 *
 * The refund-to-source toast names what the server asked the gateway for, not the amount the row showed.
 */
import { refundSentToast } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";
import { PROPOSED_TOAST } from "@/components/dashboard/backoffice/money/ops-door";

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

it("says so when the capture was already refunded, or when a second admin must approve", () => {
  expect(refundSentToast({ result: { captureStatus: "REFUNDED" } })).toBe(
    "This capture is already refunded",
  );
  expect(refundSentToast({ status: "PROPOSED" })).toBe(PROPOSED_TOAST);
});
