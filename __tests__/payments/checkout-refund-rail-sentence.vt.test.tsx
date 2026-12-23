/**
 * Where a refund goes, as plan checkout says it before the buyer pays: read
 * from the amounts the page priced, never from the referral credit switch.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  useSession: () => ({ data: null }),
}));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
}));

import {
  PlanCheckoutShell,
  type CheckoutPlanAdapter,
} from "@/app/checkout/plans/components/PlanCheckoutShell";
import {
  CancellationPolicyNote,
  purchaseFundingOf,
} from "@/components/booking/CancellationPolicyNote";
import type { ReferralPricing } from "@/lib/referrals/promo-math";

const CREDIT_PAISE = 46_172;
const pricing: { current: ReferralPricing } = {
  current: { welcomeDiscount: null, creditCapBps: 0, promoFeeBps: 0 },
};

/** The one-to-one checkout, with its real cancellation note in the footer. */
const adapter = (basePricePaise: number): CheckoutPlanAdapter => ({
  appointmentType: "CONSULTATION",
  isLoading: false,
  error: null,
  missingMessage: null,
  expertProfileId: "expert-1",
  header: {
    user: { name: "Asha" },
    headline: "Career coach",
    typeLabel: "Consultation",
    title: "Career call",
  },
  detailsTitle: "Consultation Details",
  detailRows: null,
  groupDisclosure: false,
  basePricePaise,
  pricingTitle: "Pricing",
  feeLabel: "Fee",
  includes: [],
  renderFooter: (ctx) => (
    <CancellationPolicyNote
      eventKind="individual"
      funding={ctx.purchaseFunding}
      viewerZone={{ zone: "Asia/Kolkata", own: true }}
    />
  ),
  checkoutPlanFields: null,
  soldOut: false,
  mockFlow: {
    kind: "direct",
    successTitle: "Booked",
    confirmation: () => "Booked",
  },
});

beforeEach(() => {
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/checkout/context") {
      return Response.json({
        gstRegistered: true,
        referralCreditsPaise: CREDIT_PAISE,
      });
    }
    if (url.startsWith("/api/checkout/referral-pricing")) {
      return Response.json(pricing.current);
    }
    return Response.json({}, { status: 404 });
  });
});

async function openAndSwitchCreditsOn(basePricePaise: number) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PlanCheckoutShell
        useAdapter={() => adapter(basePricePaise)}
        planId="plan-1"
        searchParams={{}}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("switch"));
}

const CARD =
  "Any refund reaches your original payment method in 5–7 working days.";
const MIX =
  "Any refund is split the way you paid: the part paid by card or UPI reaches your original payment method in 5–7 working days, and the part paid with credits goes back to your referral credit balance.";

it("names both places when credits pay part of the price", async () => {
  pricing.current = {
    welcomeDiscount: null,
    creditCapBps: 10_000,
    promoFeeBps: 2_000,
  };
  await openAndSwitchCreditsOn(280_000);

  await waitFor(() => expect(screen.getByText(MIX)).toBeTruthy());
  expect(screen.queryByText(/not to a card/)).toBeNull();
});

it("names only the payment method when the switch is on and no credit is applied", async () => {
  pricing.current = { welcomeDiscount: null, creditCapBps: 0, promoFeeBps: 0 };
  await openAndSwitchCreditsOn(280_000);

  await waitFor(() => expect(screen.getByText(CARD)).toBeTruthy());
  expect(screen.queryByText(/referral credit balance/)).toBeNull();
});

it.each([
  [
    { organizationId: null, toPayPaise: 0, creditsAppliedPaise: 500 },
    "credits",
  ],
  [
    { organizationId: null, toPayPaise: 500, creditsAppliedPaise: 0 },
    "gateway",
  ],
  [
    { organizationId: "org-1", toPayPaise: 500, creditsAppliedPaise: 0 },
    "organization",
  ],
])("reads the rail from %o", (priced, kind) => {
  expect(purchaseFundingOf(priced).kind).toBe(kind);
});
