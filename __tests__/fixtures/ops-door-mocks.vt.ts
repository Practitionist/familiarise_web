/**
 * Module stand-ins for the back-office money doors' route tests, each used as a
 * `jest.mock` factory through `jest.requireActual`.
 */

/** `lib/auth-helpers`: an admin, freshly signed in, so step-up passes. */
import { vi } from "vitest";
export function adminSurfaceModule(): object {
  return {
    requireBackofficeSurface: vi.fn(async function () {
      return {
        session: {
          user: { id: "admin_1", role: "ADMIN" },
          session: { createdAt: new Date() },
        },
      };
    }),
  };
}

/** `lib/backoffice/money-limit`: no money-ops budget is spent. */
export function moneyBudgetModule(): object {
  return { assertMoneyOpsBudget: vi.fn() };
}

/** `lib/backoffice/refund-eligibility`: every door is open; eligibility has its own suite on real rows. */
export async function openRefundDoorModule(): Promise<object> {
  const { assertTopUpOfPayment } = (await vi.importActual<
    typeof import("../../lib/backoffice/refund-eligibility")
  >(
    "../../lib/backoffice/refund-eligibility",
  )) as typeof import("../../lib/backoffice/refund-eligibility");
  return {
    assertRefundDoorOpen: vi.fn(async () => undefined),
    assertTopUpOfPayment,
  };
}
