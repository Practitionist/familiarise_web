/**
 * Import first in a suite that charges a member for a session past the limit: it registers the mocks for the charge
 * page's edges (who is signed in and the gateway, whose orders and refunds succeed) before those modules load.
 */
import { randomUUID } from "node:crypto";
import { vi } from "vitest";

const signedIn = vi.hoisted(() => ({ userId: "", adminId: "operator" }));
/** The member the charge page sees, and the admin our own doors see. */
export const payer = signedIn;

vi.unmock("../../../lib/payments/operations/booking-refund");
vi.mock("../../../lib/payments/core/razorpay", async () => ({
  ...(await vi.importActual<
    typeof import("../../../lib/payments/core/razorpay")
  >("../../../lib/payments/core/razorpay")),
  createRazorpayOrder: async ({ amount }: { amount: number }) => ({
    id: `order_dbtier_${randomUUID()}`,
    amount,
    currency: "INR",
  }),
  createRazorpayRefund: async ({ amount }: { amount: number }) => ({
    refundId: `rfnd_${randomUUID()}`,
    amount,
    currency: "INR",
    status: "SUCCEEDED",
  }),
  getRazorpayClient: () => null,
}));
vi.mock("../../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: { id: signedIn.userId } } }),
  // An owner on the organisation's own pages, and an admin on ours.
  requireOrgAccess: async (organizationId: string) => ({
    error: null,
    member: { id: "owner", role: "OWNER" },
    org: { id: organizationId, status: "ACTIVE" },
  }),
  requireBackofficeSurface: async () => ({
    session: {
      user: { id: signedIn.adminId, role: "ADMIN" },
      session: { createdAt: new Date() },
    },
  }),
}));
