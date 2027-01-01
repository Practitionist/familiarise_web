/**
 * A refusal the pay button gets back from checkout reaches the plan type's own
 * handler, and the shell still shows the refusal's sentence.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mockToast = vi.hoisted(() => vi.fn());
/** What the pay button answers with. */
const mockAnswer = vi.hoisted(() => ({ current: {} as object }));
const REFUSAL = {
  description: "The sessions on offer for this batch changed.",
  code: "CLASS_PRICE_CHANGED",
  errorType: "BOOKING_RULE_ERROR",
};
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
// The pay button, answered with the failure under test.
vi.mock("@/app/checkout/components/RazorpayCheckout", () => ({
  __esModule: true,
  default: (props: { onPaymentError: (error: object) => void }) => (
    <button
      type="button"
      onClick={() => props.onPaymentError(mockAnswer.current)}
    >
      Pay
    </button>
  ),
}));

import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { PayExistingOrder } from "@/app/checkout/pay/[paymentId]/PayExistingOrder";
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
  mockAnswer.current = REFUSAL;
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

const renderShell = (adapter: CheckoutPlanAdapter) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanCheckoutShell
        useAdapter={() => adapter}
        planId="plan-1"
        searchParams={{}}
      />
    </QueryClientProvider>,
  );

it("hands the pay button's CLASS_PRICE_CHANGED to the class page and still shows its sentence", () => {
  renderShell(classAdapter);

  fireEvent.click(screen.getByRole("button", { name: "Pay" }));

  expect(onCheckoutRefusal).toHaveBeenCalledWith({
    error: "The sessions on offer for this batch changed.",
    errorType: "BOOKING_RULE_ERROR",
    code: "CLASS_PRICE_CHANGED",
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "The sessions on offer for this batch changed.",
  );
  expect(mockToast).not.toHaveBeenCalled();
});

const INTERNATIONAL_CARD = {
  fromGateway: true,
  code: "BAD_REQUEST_ERROR",
  reason: "international_transaction_not_allowed",
  description: "International cards are not accepted",
};
const USE_AN_INDIAN_CARD =
  "This card can't be used here. Please use an Indian debit or credit card, UPI or net banking.";

it("words a gateway failure by its reason on a page that reads refusals itself, as consultations do", () => {
  mockAnswer.current = INTERNATIONAL_CARD;
  renderShell({ ...classAdapter, paymentErrorsAsRefusals: true });

  fireEvent.click(screen.getByRole("button", { name: "Pay" }));

  expect(screen.getByRole("alert")).toHaveTextContent(USE_AN_INDIAN_CARD);
});

it("words a gateway failure by its reason on the page that pays an approved request", () => {
  mockAnswer.current = INTERNATIONAL_CARD;
  render(
    <PayExistingOrder
      order={{
        orderId: "order_1",
        paymentId: "pay-1",
        amount: 50_000,
        currency: "INR",
      }}
      description="Consultation"
      needsBuyerState={false}
      taxContext={{ billingStateCode: null }}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Pay" }));

  expect(screen.getByRole("alert")).toHaveTextContent(USE_AN_INDIAN_CARD);
});
