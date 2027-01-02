/**
 * @vitest-environment jsdom
 *
 * What the price card does around the press: the button waits for the tax and the buyer's offers, its
 * words follow who pays, and a refusal stays beside it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const session = vi.hoisted(() => ({
  data: null as null | {
    user: { organizationMemberships: Array<Record<string, unknown>> };
  },
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => session }));
vi.mock("@/hooks/useMaintenanceGuard", () => ({
  useMaintenanceGuard: () => ({ isBlocked: false, blockReason: null }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/app/checkout/components/OrgPayerSelector", () => ({
  OrgPayerSelector: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect("org-1")}>
      Bill the organisation
    </button>
  ),
}));

import { useBillingState } from "@/app/checkout/components/BillingStateSelect";
import {
  PlanCheckoutShell,
  type CheckoutPlanAdapter,
} from "@/app/checkout/plans/components/PlanCheckoutShell";

const plan = (basePricePaise: number): CheckoutPlanAdapter => ({
  appointmentType: "CLASS",
  isLoading: false,
  error: null,
  missingMessage: null,
  expertProfileId: undefined,
  header: {
    user: undefined,
    headline: "Teacher",
    typeLabel: "Class",
    title: "Systems design",
  },
  detailsTitle: "Class details",
  detailRows: null,
  groupDisclosure: false,
  basePricePaise,
  pricingTitle: "Class pricing",
  feeLabel: "Enrollment fee",
  includes: [],
  renderFooter: () => null,
  checkoutPlanFields: {
    appointmentType: "CLASS",
    planId: "plan-1",
    eventId: "class-1",
    classSessionsShown: [1],
  },
  soldOut: false,
  mockFlow: { kind: "unified", type: "CLASS" },
});

const PAID = plan(100_000);
const FREE = plan(0);

const json = (status: number, body: unknown) => {
  const response = {
    ok: status < 300,
    status,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    clone: () => response,
  };
  return response;
};
const CONTEXT = {
  gstRegistered: true,
  billingStateCode: "06",
  referralCreditsPaise: 0,
};
const REFUSAL = "Payments aren't working right now.";

/** A referred buyer's offers: 10 % off up to ₹300.00, and credit up to 20 % of the price. */
const OFFERS = {
  welcomeDiscount: { bps: 1_000, maxPaise: 30_000, minOrderPaise: 50_000 },
  creditCapBps: 2_000,
  promoFeeBps: 2_000,
};

let context: () => Promise<ReturnType<typeof json>>;
let offers: () => Promise<ReturnType<typeof json>>;

beforeEach(() => {
  session.data = null;
  mockToast.mockClear();
  context = async () => json(200, CONTEXT);
  offers = async () => json(200, OFFERS);
  vi.spyOn(console, "error").mockImplementation(() => {});
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/checkout/context") return context();
    if (url.startsWith("/api/checkout/referral-pricing")) return offers();
    if (url === "/api/checkout") return json(400, { error: REFUSAL });
    return json(404, {});
  }) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const renderShell = (adapter: CheckoutPlanAdapter) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PlanCheckoutShell
        useAdapter={() => adapter}
        planId="plan-1"
        searchParams={{}}
      />
    </QueryClientProvider>,
  );

const member = (fundingSource: string) => ({
  user: {
    organizationMemberships: [
      {
        organizationId: "org-1",
        organizationName: "Sample Company",
        fundingSource,
      },
    ],
  },
});

describe("the pay button waits for the tax", () => {
  it("is blocked while the tax loads", () => {
    context = () => new Promise(() => {});
    renderShell(PAID);
    expect(screen.getByRole("button", { name: "Pay" })).toBeDisabled();
  });

  it("stays blocked when the tax failed, and a retry unblocks it", async () => {
    context = async () => json(500, {});
    renderShell(PAID);
    // One retry beside the total, one in the phone's bar.
    const [retry] = await screen.findAllByRole("button", { name: "Try again" });
    expect(screen.getByRole("button", { name: "Pay" })).toBeDisabled();

    context = async () => json(200, CONTEXT);
    fireEvent.click(retry);
    expect(
      await screen.findByRole("button", { name: "Pay ₹1,180.00" }),
    ).toBeEnabled();
  });

  it("shows no tax row while GST is not charged", async () => {
    context = async () => json(200, { ...CONTEXT, gstRegistered: false });
    renderShell(PAID);
    await screen.findByRole("button", { name: "Pay ₹1,000.00" });
    expect(screen.queryByText(/GST \(|Tax \(/)).toBeNull();
  });
});

describe("the offers the server charges with are in the total", () => {
  /** With an expert, whose sale the buyer's offers belong to; its footer names who a refund goes back to. */
  const OFFERED: CheckoutPlanAdapter = {
    ...PAID,
    expertProfileId: "cp-1",
    renderFooter: ({ purchaseFunding }) => `Refund to: ${purchaseFunding.kind}`,
  };
  // ₹900.00 plus 18 % GST, then ₹50.00 of credit.
  const WITH_WELCOME = "Pay ₹1,062.00";
  const WITH_BOTH = "Pay ₹1,012.00";
  const CREDITS = "Use referral credits";
  const inCard = (text: string) =>
    within(screen.getByRole("region", { name: "Class pricing" })).getByText(
      text,
    );

  it("names no total while the offers load or when they failed, and a retry brings it", async () => {
    offers = async () => json(500, {});
    renderShell(OFFERED);
    const [retry] = await screen.findAllByRole("button", { name: "Try again" });
    expect(screen.getByRole("button", { name: "Pay" })).toBeDisabled();
    expect(screen.queryByText("₹1,180.00")).toBeNull();

    offers = async () => json(200, OFFERS);
    fireEvent.click(retry);
    expect(
      await screen.findByRole("button", { name: WITH_WELCOME }),
    ).toBeEnabled();
  });

  it("keeps the welcome discount and the credit for a buyer who pays with their own card and names an organisation for its reports", async () => {
    context = async () =>
      json(200, { ...CONTEXT, referralCreditsPaise: 5_000 });
    session.data = member("PERSONAL");
    renderShell(OFFERED);
    await screen.findByRole("button", { name: WITH_WELCOME });
    fireEvent.click(screen.getByText("Bill the organisation"));
    expect(screen.getByRole("button", { name: WITH_WELCOME })).toBeEnabled();
    fireEvent.click(await screen.findByRole("switch", { name: CREDITS }));
    expect(screen.getByRole("button", { name: WITH_BOTH })).toBeEnabled();
    expect(screen.getByText("Refund to: split")).toBeTruthy();
  });

  it("drops both once the organisation pays", async () => {
    context = async () =>
      json(200, { ...CONTEXT, referralCreditsPaise: 5_000 });
    session.data = member("WALLET");
    renderShell(OFFERED);
    await screen.findByRole("button", { name: WITH_WELCOME });
    fireEvent.click(await screen.findByRole("switch", { name: CREDITS }));
    fireEvent.click(screen.getByText("Bill the organisation"));
    expect(inCard("₹1,180.00")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: CREDITS })).toBeNull();
    expect(screen.getByText("Refund to: organization")).toBeTruthy();
  });
});

describe("the button says what the press does", () => {
  it.each(["WALLET", "INVOICE", "LICENSE"])(
    "names the organisation that pays on the %s rail",
    async (fundingSource) => {
      session.data = member(fundingSource);
      renderShell(PAID);
      await screen.findByRole("button", { name: "Pay ₹1,180.00" });
      fireEvent.click(screen.getByText("Bill the organisation"));
      expect(
        screen.getByRole("button", { name: "Book with Sample Company" }),
      ).toBeEnabled();
    },
  );

  it("keeps the price when the organisation only gets the report", async () => {
    session.data = member("PERSONAL");
    renderShell(PAID);
    await screen.findByRole("button", { name: "Pay ₹1,180.00" });
    fireEvent.click(screen.getByText("Bill the organisation"));
    expect(screen.getByRole("button", { name: "Pay ₹1,180.00" })).toBeEnabled();
  });

  it("confirms a booking with nothing to pay", async () => {
    renderShell(FREE);
    expect(
      await screen.findByRole("button", { name: "Confirm booking" }),
    ).toBeEnabled();
    expect(screen.queryByRole("button", { name: /^Pay/ })).toBeNull();
  });
});

it("keeps why a payment was refused beside the button until the next press", async () => {
  renderShell(PAID);
  const pay = await screen.findByRole("button", { name: "Pay ₹1,180.00" });
  fireEvent.click(pay);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(REFUSAL);
  expect(mockToast).not.toHaveBeenCalled();
  fireEvent.change(screen.getByPlaceholderText("Enter discount code"), {
    target: { value: "SAVE" },
  });
  expect(screen.getByRole("alert")).toHaveTextContent(REFUSAL);

  // The next press clears it before asking again.
  vi.mocked(globalThis.fetch).mockImplementation(() => new Promise(() => {}));
  fireEvent.click(pay);
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
});

it("knows the remembered state in the same render as the total, so the first press counts", () => {
  const seen: Array<string | null> = [];
  const { rerender } = renderHook(
    ({ billingStateCode }: { billingStateCode: string | null }) => {
      seen.push(useBillingState({ billingStateCode }, null).selectProps.value);
    },
    { initialProps: { billingStateCode: null as string | null } },
  );
  seen.length = 0;
  rerender({ billingStateCode: "06" });
  expect(seen[0]).toBe("06");
});
