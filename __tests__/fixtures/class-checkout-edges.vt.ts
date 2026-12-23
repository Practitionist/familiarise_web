/**
 * Imported for its effect, ahead of the class checkout handler: Sentry, the
 * refund and earnings writers, email and notices, the Stream channel actions,
 * system events, DPDP consent and slot timing are doubles that never refuse.
 */
import { vi } from "vitest";
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  startSpan: (_o: unknown, fn: () => unknown) => fn(),
}));
vi.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: vi.fn(),
}));
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: vi.fn(),
  reverseEarningsForPayment: vi.fn(),
}));
vi.mock("../../lib/email", () => ({
  __esModule: true,
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: vi.fn(), error: vi.fn() },
}));
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    __esModule: true,
    recordSystemError: () => Promise.resolve(),
    recordSystemErrorSafe: () => Promise.resolve(),
  };
});
vi.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/payments/utils/slot-validation", () => ({
  __esModule: true,
  validateSlotTiming: vi.fn().mockReturnValue(null),
}));
