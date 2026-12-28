/** Import it first: Razorpay then answers that no order holds a payment, so an unpaid one may lapse. */
import { vi } from "vitest";

vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  cancelRazorpayOrder: async () => "no_live_payment",
}));
