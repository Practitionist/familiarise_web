/**
 * A refusal the pay button gets back from checkout reaches the plan type's own
 * handler, and the shell still shows the refusal's sentence.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
// The pay button, answered by checkout with the refusal under test.
vi.mock("@/app/checkout/components/RazorpayCheckout", () => ({
  __esModule: true,
  default: (props: { onPaymentError: (error: object) => void }) => (
    <button
      type="button"
      onClick={() =>
        props.onPaymentError({
          description: "The sessions on offer for this batch changed.",
          code: "CLASS_PRICE_CHANGED",
          errorType: "BOOKING_RULE_ERROR",
        })
      }
    >
      Pay
    </button>
  ),
}));

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import {
  PlanCheckoutShell,
  type CheckoutPlanAdapter,
} from "@/app/checkout/plans/components/PlanCheckoutShell";

const onCheckoutRefusal = vi.fn(() => false);

const classAdapter: CheckoutPlanAdapter = {
  appointmentType: "CLASS",
  isLoading: false,
  error: null,
  missingMessage: null,
  expertProfileId: "expert-1",
  header: {
    user: { name: "Asha" },
    headline: "Potter",
    typeLabel: "Class",
    title: "Pottery",
  },
  detailsTitle: "Class Details",
  detailRows: null,
  groupDisclosure: false,
  basePricePaise: 50_000,
  pricingTitle: "Class Pricing",
  feeLabel: "Enrollment Fee",
  includes: [],
  renderFooter: () => null,
  checkoutPlanFields: {
    appointmentType: "CLASS",
    planId: "plan-1",
    eventId: "class-1",
    classSessionsShown: [2, 4],
  },
  soldOut: false,
  onCheckoutRefusal,
  mockFlow: { kind: "unified", type: "CLASS" },
};

beforeEach(() => {
  mockToast.mockClear();
  onCheckoutRefusal.mockClear();
  // The shell's own lookups fail loudly here; they are not under test.
  vi.spyOn(console, "error").mockImplementation(() => {});
  // Every lookup the shell makes for itself answers "nothing here".
  globalThis.fetch = vi.fn(async function () {
    return {
      ok: false,
      status: 404,
      json: async () => ({}),
    };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("hands the pay button's CLASS_PRICE_CHANGED to the class page and still toasts its sentence", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanCheckoutShell
        useAdapter={() => classAdapter}
        planId="plan-1"
        searchParams={{}}
      />
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Pay" }));

  expect(onCheckoutRefusal).toHaveBeenCalledWith({
    error: "The sessions on offer for this batch changed.",
    errorType: "BOOKING_RULE_ERROR",
    code: "CLASS_PRICE_CHANGED",
  });
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({
      description: "The sessions on offer for this batch changed.",
      variant: "destructive",
    }),
  );
});
