/**
 * @vitest-environment node
 */

// The payment-link bell names the booking it charges for, and no booking when the request has none.

import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockNotifyPaymentLink = vi.hoisted(() => vi.fn());
const mockFindUnique = vi.hoisted(() => vi.fn());

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: {
      findUnique: (...a: unknown[]) => mockFindUnique(...a),
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
  },
}));
vi.mock("../../lib/payments/operations/approval-payment", () => ({
  createApprovalPaymentIntent: vi.fn(async function () {
    return {
      paymentId: "pay_1",
      paymentIntentId: "order_1",
      checkoutUrl: "https://pay/1",
      amountPaise: 5000,
      expiresAt: new Date("2027-01-01T00:00:00Z"),
    };
  }),
  ApprovalTooCloseToStartError: class extends Error {},
  ApprovalWindowLapsedError: class extends Error {},
}));
vi.mock("../../lib/booking/pay-link-persist", () => ({
  reconcileOrphanedPayLink: vi.fn(),
}));
vi.mock("../../lib/email", () => ({
  emailPayUrl: (_id: string, url: string) => url,
  sendPaymentLinkEmail: vi.fn(async () => undefined),
}));
vi.mock("../../lib/novu", () => ({
  notifyPaymentLink: (...a: unknown[]) => mockNotifyPaymentLink(...a),
  notificationScope: () => ({}),
}));

import { mintApprovalPaymentAfterCommit } from "@/lib/booking/approve-request";

const request = (appointment: { id: string; occurrences: [] } | null) => ({
  id: "cons_1",
  status: "APPROVED_PENDING_PAYMENT",
  pendingPaymentUrl: null,
  requestNotes: null,
  requestedBy: { user: { id: "u_1", name: "Sam", email: "sam@x.test" } },
  consultationPlan: {
    id: "plan_1",
    title: "Plan",
    expertProfile: { user: { name: "Olivia" } },
  },
  appointment,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  mockNotifyPaymentLink.mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

it.each([
  ["a booking", { id: "apt_1", occurrences: [] as [] }, "apt_1"],
  ["no booking", null, undefined],
])("with %s", async (_case, appointment, appointmentId) => {
  mockFindUnique.mockResolvedValue(request(appointment));
  await mintApprovalPaymentAfterCommit({ kind: "consultation", id: "cons_1" });
  expect(mockNotifyPaymentLink.mock.calls[0][1].appointmentId).toBe(
    appointmentId,
  );
});
