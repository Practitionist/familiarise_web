/**
 * @vitest-environment jsdom
 *
 * One smoke render per plan type through the shared checkout shell: the plan
 * loads, the details and pricing card render, a non-whole-rupee total shows its
 * paise, and Razorpay is offered. An unknown outcome reads "still confirming"
 * through each shell's own payment-error handler.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { Suspense } from "react";

// Next supplies React's `use` at runtime; the page props are plain resolved values here.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: (promise: { __value: unknown }) => promise.__value,
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/hooks/useMaintenanceGuard", () => ({
  useMaintenanceGuard: () => ({ isBlocked: false, blockReason: null }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
/** Each press of a pay button with the order it would send; a queued refusal answers the next press. */
const mockPay = vi.hoisted(() => ({
  presses: [] as Array<{ discountCode?: string; shownTotalPaise?: number }>,
  refusals: [] as Array<Record<string, unknown>>,
}));
// Pressed on a page that showed the order free, the server answers with ₹1,179.41 to pay.
vi.mock("@/app/checkout/components/RazorpayCheckout", () => ({
  __esModule: true,
  default: ({
    label = "Pay with Razorpay",
    checkoutData,
    disabled,
    onPaidWhenFree,
    onPaymentError,
  }: {
    label?: string;
    checkoutData: { discountCode?: string; shownTotalPaise?: number };
    disabled?: boolean;
    onPaidWhenFree?: (order: { amount: number; currency: string }) => void;
    onPaymentError: (error: Record<string, unknown>) => void;
  }) => (
    <button
      type="button"
      disabled={disabled}
      onClick={() => {
        mockPay.presses.push(checkoutData);
        const refusal = mockPay.refusals.shift();
        if (refusal) onPaymentError(refusal);
        else onPaidWhenFree?.({ amount: 117941, currency: "INR" });
      }}
    >
      {label}
    </button>
  ),
}));
vi.mock("@/app/checkout/components/OrgPayerSelector", () => ({
  OrgPayerSelector: () => null,
}));
vi.mock("@/app/explore/experts/[expertId]/hooks/useAvailabilityWindow", () => ({
  isSlotStillOffered: async () => true,
}));
vi.mock("@/app/explore/experts/[expertId]/hooks/useChooseAnotherTime", () => ({
  chooseAnotherTimeHref: () => "/explore/experts/cp1?conflict=1",
  useChooseAnotherTime: () => vi.fn(),
}));
vi.mock("@/lib/booking/batch-cards", () => ({
  deriveBatchCards: () => [
    {
      classId: "c1",
      label: "Batch 1",
      canEnrol: true,
      enrolment: {
        state: "open",
        basePaise: 99950,
        isLateJoin: false,
        remaining: 8,
        soldOrdinals: [1, 2, 3, 4, 5, 6, 7, 8],
        N: 8,
      },
      seats: 12,
    },
  ],
}));

import WebinarCheckoutPage from "@/app/checkout/plans/webinar/[planId]/page";
import ClassCheckoutPage from "@/app/checkout/plans/class/[planId]/page";
import ConsultationCheckoutPage from "@/app/checkout/plans/consultation/[planId]/page";
import MentorshipCheckoutPage from "@/app/checkout/plans/mentorship/[planId]/page";
import { firstCycleLines } from "@/app/checkout/plans/adapters/first-cycle-lines";
import { OUTCOME_UNKNOWN_MESSAGE } from "@/lib/fetch-helpers";
import { checkoutSchema } from "@/schemas/checkout";

const future = (hours: number) =>
  new Date(Date.now() + hours * 3_600_000).toISOString();

const expertProfile = {
  id: "cp1",
  headline: "Career coach",
  domain: null,
  user: { id: "u1", name: "Asha Rao", image: "", workExperiences: [] },
};
const basePlan = {
  id: "plan1",
  title: "Plan title",
  pricePaise: 99950,
  expertProfile,
  language: "English",
  level: "ALL_LEVELS",
  durationInHours: 1,
  durationInMonths: 1,
  sessionsPerWeek: 2,
  maxParticipants: 10,
  refundWindowHours: 24,
};

const PLANS: Record<string, unknown> = {
  "/api/plans/webinars/plan1": {
    data: {
      ...basePlan,
      webinars: [
        {
          id: "w1",
          status: "SCHEDULED",
          appointment: {
            occurrences: [{ startsAt: future(48), endsAt: future(49) }],
            _count: { participants: 1 },
          },
        },
      ],
    },
  },
  "/api/plans/classes/plan1": {
    data: { ...basePlan, classes: [{ id: "c1", appointment: null }] },
  },
  "/api/plans/consultations/plan1": { data: basePlan },
  "/api/plans/mentorships/plan1": {
    data: { ...basePlan, totalSessions: 8 },
  },
};

beforeEach(() => {
  mockToast.mockClear();
  mockPay.presses = [];
  mockPay.refusals = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const body =
      url === "/api/checkout/context"
        ? {
            gstRegistered: true,
            billingStateCode: "06",
            referralCreditsPaise: 0,
          }
        : url === "/api/referrals/credits/available"
          ? { data: { totalAvailable: 0 } }
          : url.startsWith("/api/checkout/referral-pricing")
            ? { welcomeDiscount: null, creditCapBps: 0, promoFeeBps: 2_000 }
            : PLANS[url];
    return { ok: body !== undefined, status: 200, json: async () => body };
  }) as unknown as typeof fetch;
});

function renderPage(page: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Suspense fallback={null}>{page}</Suspense>
    </QueryClientProvider>,
  );
}

const resolved = <T,>(value: T) =>
  Object.assign(Promise.resolve(value), { __value: value });
const params = resolved({ planId: "plan1" });
const search = (query: Record<string, string>) => resolved(query);

/** The pay button once the total is known, whatever the figure. */
const PAY = /^Pay ₹/;

// 999.50 + 18% GST = 1,179.41: not a whole rupee, so the paise must show.
async function findPricedCheckout(title: string) {
  const summary = await screen.findByRole(
    "region",
    { name: title },
    { timeout: 4000 },
  );
  const total = await within(summary).findByText("₹1,179.41");
  return { heading: summary, total };
}

/** The price card's own figure; a phone's pay bar repeats the total beside the button. */
const inSummary = () =>
  within(screen.getByRole("region", { name: /pricing$/ }));

describe("shared plan checkout", () => {
  it("renders the webinar checkout", async () => {
    renderPage(
      <WebinarCheckoutPage
        params={params}
        searchParams={search({ eventId: "w1" })}
      />,
    );
    const { heading, total } = await findPricedCheckout("Webinar pricing");
    expect(heading).toBeTruthy();
    expect(total).toBeTruthy();
    expect(screen.getByText("Pay ₹1,179.41")).toBeTruthy();
    // A viewer outside their own zone reads the label once per time.
    expect(document.body.textContent).toMatch(/\d:\d\d [AP]M UTC/);
    expect(document.body.textContent).not.toMatch(/UTC UTC/);
  });

  it("renders the class checkout", async () => {
    renderPage(
      <ClassCheckoutPage
        params={params}
        searchParams={search({ eventId: "c1" })}
      />,
    );
    const { heading, total } = await findPricedCheckout("Class pricing");
    expect(heading).toBeTruthy();
    expect(total).toBeTruthy();
    expect(screen.getByText("Pay ₹1,179.41")).toBeTruthy();
  });

  it("renders the consultation checkout", async () => {
    renderPage(
      <ConsultationCheckoutPage
        params={params}
        searchParams={search({
          startsAt: future(48),
          endsAt: future(49),
          availabilityWindowWeeklyId: "aw1",
        })}
      />,
    );
    const { heading, total } = await findPricedCheckout("Consultation pricing");
    expect(heading).toBeTruthy();
    expect(total).toBeTruthy();
    expect(screen.getByText("Pay ₹1,179.41")).toBeTruthy();
  });

  it("a free consultation offers one confirm button and no payer, method or refund copy", async () => {
    PLANS["/api/plans/consultations/free"] = {
      data: { ...basePlan, pricePaise: 0 },
    };
    renderPage(
      <ConsultationCheckoutPage
        params={resolved({ planId: "free" })}
        searchParams={search({
          startsAt: future(48),
          endsAt: future(49),
          availabilityWindowWeeklyId: "aw1",
        })}
      />,
    );
    await screen.findByRole(
      "button",
      { name: "Confirm booking" },
      { timeout: 4000 },
    );
    expect(screen.queryByRole("button", { name: /^Pay/ })).toBeNull();
    expect(screen.queryByText(/Billing state/)).toBeNull();
    expect(screen.queryByText("Includes")).toBeNull();
    expect(screen.queryByText(/If you cancel/)).toBeNull();
  });

  it("a free order the server prices stops, shows the new price and asks again", async () => {
    PLANS["/api/plans/consultations/stale"] = {
      data: { ...basePlan, pricePaise: 0 },
    };
    renderPage(
      <ConsultationCheckoutPage
        params={resolved({ planId: "stale" })}
        searchParams={search({
          startsAt: future(48),
          endsAt: future(49),
          availabilityWindowWeeklyId: "aw1",
        })}
      />,
    );
    const confirm = await screen.findByRole(
      "button",
      { name: "Confirm booking" },
      { timeout: 4000 },
    );
    PLANS["/api/plans/consultations/stale"] = { data: basePlan };
    fireEvent.click(confirm);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "The price changed to ₹1,179.41.",
    );
    expect(
      await screen.findByRole("button", { name: "Pay ₹1,179.41" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Confirm booking" }),
    ).toBeNull();
    expect(await inSummary().findByText("₹1,179.41")).toBeTruthy();
  });

  it("a fully booked mentorship checkout says so on its disabled pay button", async () => {
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              fits: 8,
              needed: 8,
              weeks: 4,
              fullyBooked: true,
              zone: "Asia/Kolkata",
            }),
          }
        : routed(input),
    );
    renderPage(
      <MentorshipCheckoutPage
        params={params}
        searchParams={search({ schedulingPeriodStartsAt: future(96) })}
      />,
    );
    const button = await screen.findByRole(
      "button",
      { name: "Fully booked" },
      { timeout: 4000 },
    );
    expect(button).toHaveProperty("disabled", true);
    expect(screen.queryByRole("button", { name: /^Pay/ })).toBeNull();
    expect(screen.queryByText("Sold out")).toBeNull();
  });

  it("renders the mentorship checkout with the pay-now line", async () => {
    renderPage(
      <MentorshipCheckoutPage params={params} searchParams={search({})} />,
    );
    const { heading, total } = await findPricedCheckout("Mentorship pricing");
    expect(heading).toBeTruthy();
    expect(total).toBeTruthy();
    expect(screen.getByText("Pay ₹1,179.41")).toBeTruthy();
    expect(await screen.findByText(/You pay/)).toBeTruthy();
  });

  it("an elapsed-start warning from the viewer zone clears once the expert's zone says the cycle is still open", async () => {
    // UTC cycle ends 17 Jan 00:00Z; the expert's (UTC-11) ends 17 Jan 11:00Z.
    const now = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse("2026-01-17T05:00:00.000Z"));
    let answerFeasibility: (zone: string) => void = () => {};
    const feasibility = new Promise<string>((resolve) => {
      answerFeasibility = resolve;
    });
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? feasibility.then((zone) => ({
            ok: true,
            status: 200,
            json: async () => ({
              fits: 8,
              needed: 8,
              weeks: 4,
              fullyBooked: false,
              zone,
            }),
          }))
        : routed(input),
    );
    try {
      renderPage(
        <MentorshipCheckoutPage
          params={params}
          searchParams={search({
            schedulingPeriodStartsAt: "2026-01-10T12:00:00.000Z",
          })}
        />,
      );
      const warning =
        "The start date has passed. Please go back and pick a new one.";
      expect(
        await screen.findByText(warning, {}, { timeout: 4000 }),
      ).toBeTruthy();
      await act(async () => answerFeasibility("Pacific/Pago_Pago"));
      await waitFor(() => expect(screen.queryByText(warning)).toBeNull());
    } finally {
      now.mockRestore();
    }
  });

  it("an elapsed start still says so when the feasibility read fails", async () => {
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? { ok: false, status: 500, json: async () => ({}) }
        : routed(input),
    );
    renderPage(
      <MentorshipCheckoutPage
        params={params}
        searchParams={search({
          schedulingPeriodStartsAt: new Date(
            Date.now() - 60 * 86_400_000,
          ).toISOString(),
        })}
      />,
    );
    expect(
      await screen.findByText(
        "The start date has passed. Please go back and pick a new one.",
        {},
        { timeout: 4000 },
      ),
    ).toBeTruthy();
  });

  it("prints the first cycle in the zone the server cuts it in, with its label", async () => {
    // 20:00 UTC, ten days out: the next calendar day in India.
    const day = new Date(Date.now() + 10 * 86_400_000);
    day.setUTCHours(20, 0, 0, 0);
    const start = day.toISOString();
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              fits: 8,
              needed: 8,
              weeks: 4,
              fullyBooked: false,
              zone: "Asia/Kolkata",
            }),
          }
        : routed(input),
    );
    renderPage(
      <MentorshipCheckoutPage
        params={params}
        searchParams={search({ schedulingPeriodStartsAt: start })}
      />,
    );
    const lines = firstCycleLines(start, basePlan, "Asia/Kolkata");
    expect(
      await screen.findByText(lines.starts, {}, { timeout: 4000 }),
    ).toBeTruthy();
    expect(
      await screen.findByText((text) => text.startsWith(lines.cycle)),
    ).toBeTruthy();
  });

  it("a renewal shows the renewed plan's end as its start", async () => {
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              fits: 8,
              needed: 8,
              weeks: 4,
              fullyBooked: false,
              zone: "Asia/Kolkata",
              renewalStartsAt: "2027-01-06T18:30:00.000Z",
            }),
          }
        : routed(input),
    );
    renderPage(
      <MentorshipCheckoutPage
        params={params}
        searchParams={search({ renewsMentorshipId: "sub-1" })}
      />,
    );
    expect(
      await screen.findByText("7 Jan 2027 IST", {}, { timeout: 4000 }),
    ).toBeTruthy();
    expect(
      await screen.findByText((text) =>
        text.startsWith("7 Jan 2027 → 13 Jan 2027 IST"),
      ),
    ).toBeTruthy();
    const urls = answer.mock.calls.map(([input]) => String(input));
    expect(
      urls.some(
        (url) =>
          url.includes("/feasibility?") &&
          url.includes("renewsMentorshipId=sub-1"),
      ),
    ).toBe(true);
  });

  it("a renewal with too little open time sells once the buyer ticks, and sends the count they accepted", async () => {
    const answer = global.fetch as Mock;
    const routed = answer.getMockImplementation()!;
    answer.mockImplementation(async (input: RequestInfo | URL) =>
      String(input).startsWith("/api/plans/mentorships/plan1/feasibility")
        ? {
            ok: true,
            status: 200,
            json: async () => ({
              fits: 3,
              needed: 8,
              weeks: 4,
              fullyBooked: false,
              zone: "Asia/Kolkata",
              renewalStartsAt: "2027-01-06T18:30:00.000Z",
            }),
          }
        : routed(input),
    );
    renderPage(
      <MentorshipCheckoutPage
        params={params}
        searchParams={search({ renewsMentorshipId: "sub-1" })}
      />,
    );
    const tick = await screen.findByRole(
      "checkbox",
      { name: "I understand that some sessions may not get a time." },
      { timeout: 4000 },
    );
    expect(tick).not.toBeChecked();
    // The buyer pays here, so the warning says what for.
    await screen.findByText(
      /^Only 3 of your 8 sessions in the first 4 weeks can get a time right now\. You pay for all 8 today\./,
    );
    fireEvent.click(tick);
    fireEvent.click(await screen.findByRole("button", { name: PAY }));
    // The body as the browser sends it, read by the route's own schema.
    const sent = checkoutSchema.shape.acceptedUnplacedSessions.parse(
      JSON.parse(JSON.stringify(mockPay.presses[0])).acceptedUnplacedSessions,
    );
    expect(sent).toBe(5);
  });
  it.each([
    [
      "consultation",
      () => (
        <ConsultationCheckoutPage
          params={params}
          searchParams={search({
            startsAt: future(48),
            endsAt: future(49),
            availabilityWindowWeeklyId: "aw1",
          })}
        />
      ),
    ],
    [
      "webinar",
      () => (
        <WebinarCheckoutPage
          params={params}
          searchParams={search({ eventId: "w1" })}
        />
      ),
    ],
  ])(
    "the %s checkout reads an unknown outcome as still confirming",
    async (_type, page) => {
      renderPage(page());
      const pay = await screen.findByRole(
        "button",
        { name: "Pay ₹1,179.41" },
        { timeout: 4000 },
      );
      mockPay.refusals.push({
        outcome: "unknown",
        description: OUTCOME_UNKNOWN_MESSAGE,
      });
      fireEvent.click(pay);
      const notice = screen.getByRole("alert");
      expect(notice).toHaveTextContent("Still confirming your payment");
      expect(notice).toHaveTextContent(OUTCOME_UNKNOWN_MESSAGE);
      expect(notice).not.toHaveTextContent(
        /failed|try again|contact your bank/i,
      );
      expect(mockToast).not.toHaveBeenCalled();
    },
  );
});

describe("a discount code that changed before the order was created", () => {
  const VALIDATE = "/api/payments/discounts/validate";
  /** What the code is worth on the ₹999.50 plan when the page asks. */
  const codeWorth = (discountAmount: number) => {
    PLANS[VALIDATE] = {
      valid: true,
      code: "SAVE10",
      discountType: "PERCENTAGE",
      percentBps: 1000,
      amountPaise: null,
      discountAmount,
    };
  };
  const validations = () =>
    (global.fetch as Mock).mock.calls.filter(
      ([url]) => String(url) === VALIDATE,
    ).length;
  const priceChanged = (
    newTotalPaise: number,
    discountRemoved: boolean,
    totalUnchanged = false,
    previousTotalPaise?: number,
  ) => ({
    description: "The price changed because your discount code changed.",
    code: "DISCOUNT_PRICE_CHANGED",
    errorType: "DISCOUNT_PRICE_CHANGED_ERROR",
    body: {
      code: "DISCOUNT_PRICE_CHANGED",
      newTotalPaise,
      previousTotalPaise,
      currency: "INR",
      discountRemoved,
      totalUnchanged,
    },
  });
  const button = (name: string | RegExp) =>
    screen.getByRole("button", { name });

  /** The consultation checkout with no code applied: ₹1,179.41 to pay. */
  async function renderWithoutCode() {
    renderPage(
      <ConsultationCheckoutPage
        params={params}
        searchParams={search({
          startsAt: future(48),
          endsAt: future(49),
          availabilityWindowWeeklyId: "aw1",
        })}
      />,
    );
    await findPricedCheckout("Consultation pricing");
  }

  /** The consultation checkout with SAVE10 applied: ₹99.95 off, ₹1,061.47 to pay. */
  async function renderWithCodeApplied() {
    codeWorth(9_995);
    renderPage(
      <ConsultationCheckoutPage
        params={params}
        searchParams={search({
          startsAt: future(48),
          endsAt: future(49),
          availabilityWindowWeeklyId: "aw1",
        })}
      />,
    );
    await findPricedCheckout("Consultation pricing");
    fireEvent.change(screen.getByPlaceholderText("Enter discount code"), {
      target: { value: "save10" },
    });
    fireEvent.click(button("Apply"));
    expect(await inSummary().findByText("₹1,061.47")).toBeTruthy();
  }

  afterEach(() => {
    delete PLANS[VALIDATE];
  });

  it("shows the new total in place when the code died, and charges nothing until the buyer confirms without it", async () => {
    await renderWithCodeApplied();
    mockPay.refusals.push(priceChanged(117_941, true));

    fireEvent.click(button(PAY));

    expect(
      await screen.findByText("The price changed. New total ₹1,179.41."),
    ).toBeTruthy();
    expect(mockPay.presses).toEqual([
      expect.objectContaining({
        discountCode: "SAVE10",
        shownTotalPaise: 106_147,
      }),
    ]);
    // The dead code is gone from the page and the ordinary pay button waits for the confirm.
    expect(screen.queryByText("SAVE10")).toBeNull();
    expect(button(PAY)).toBeDisabled();

    fireEvent.click(button("Confirm and pay"));

    expect(mockPay.presses).toHaveLength(2);
    expect(mockPay.presses[1].discountCode).toBeUndefined();
    expect(mockPay.presses[1].shownTotalPaise).toBe(117_941);
  });

  it("keeps a re-valued code, re-reads what it is worth and confirms with it", async () => {
    await renderWithCodeApplied();
    // The code now takes ₹49.98 off: ₹949.52 plus 18% GST is ₹1,120.43.
    codeWorth(4_998);
    mockPay.refusals.push(priceChanged(112_043, false));

    fireEvent.click(button(PAY));

    expect(
      await screen.findByText("The price changed. New total ₹1,120.43."),
    ).toBeTruthy();
    expect(await inSummary().findByText("₹1,120.43")).toBeTruthy();
    expect(validations()).toBe(2);
    expect(screen.getByText("SAVE10")).toBeTruthy();
    expect(
      screen.getByText(
        "Your discount code now gives a different discount. Nothing has been charged.",
      ),
    ).toBeTruthy();
    expect(mockPay.presses).toHaveLength(1);

    await waitFor(() => expect(button("Confirm and pay")).toBeEnabled());
    fireEvent.click(button("Confirm and pay"));

    expect(mockPay.presses).toHaveLength(2);
    expect(mockPay.presses[1].discountCode).toBe("SAVE10");
    expect(mockPay.presses[1].shownTotalPaise).toBe(112_043);
  });

  it("asks again when the price moved once more at the confirm", async () => {
    await renderWithCodeApplied();
    codeWorth(4_998);
    mockPay.refusals.push(
      priceChanged(112_043, false),
      priceChanged(117_941, true),
    );

    fireEvent.click(button(PAY));
    await screen.findByText("The price changed. New total ₹1,120.43.");
    await waitFor(() => expect(button("Confirm and pay")).toBeEnabled());
    fireEvent.click(button("Confirm and pay"));

    expect(
      await screen.findByText("The price changed. New total ₹1,179.41."),
    ).toBeTruthy();
    expect(screen.queryByText("SAVE10")).toBeNull();
    expect(mockPay.presses).toHaveLength(2);
  });

  it("does not bring an old notice back when the buyer removes the code and applies it again", async () => {
    await renderWithCodeApplied();
    codeWorth(4_998);
    mockPay.refusals.push(priceChanged(112_043, false));
    fireEvent.click(button(PAY));
    await screen.findByText("The price changed. New total ₹1,120.43.");
    await waitFor(() => expect(button("Remove")).toBeEnabled());

    fireEvent.click(button("Remove"));
    expect(
      screen.queryByRole("button", { name: "Confirm and pay" }),
    ).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("Enter discount code"), {
      target: { value: "save10" },
    });
    fireEvent.click(button("Apply"));

    expect(await screen.findByText("SAVE10")).toBeTruthy();
    expect(await inSummary().findByText("₹1,120.43")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Confirm and pay" }),
    ).toBeNull();
    expect(button(PAY)).toBeEnabled();
  });

  it("says the total is still the same when only the split between discount and credit moved", async () => {
    await renderWithCodeApplied();
    mockPay.refusals.push(priceChanged(167_080, false, true));

    fireEvent.click(button(PAY));

    expect(
      await screen.findByText(
        "Your discount changed. Your total is still ₹1,670.80.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/The price changed/)).toBeNull();
    expect(button(PAY)).toBeDisabled();
    await waitFor(() => expect(button("Confirm and pay")).toBeEnabled());
    fireEvent.click(button("Confirm and pay"));
    expect(mockPay.presses).toHaveLength(2);
    expect(mockPay.presses[1].discountCode).toBe("SAVE10");
    // The confirm carries the server's total, not the page's own figure.
    expect(mockPay.presses[1].shownTotalPaise).toBe(167_080);
  });

  it("says the price was updated when no code was applied, and confirms the server's total", async () => {
    await renderWithoutCode();
    mockPay.refusals.push(priceChanged(130_000, false, false, 117_941));

    fireEvent.click(button(PAY));

    // Both prices, so the buyer sees what moved before confirming.
    expect(
      await screen.findByText("The price changed from ₹1,179.41 to ₹1,300.00."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "The price was updated since this page loaded. Nothing has been charged.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Your discount code/)).toBeNull();
    expect(mockPay.presses).toEqual([
      expect.objectContaining({ shownTotalPaise: 117_941 }),
    ]);
    expect(mockPay.presses[0].discountCode).toBeUndefined();
    expect(validations()).toBe(0);

    fireEvent.click(button("Confirm and pay"));

    expect(mockPay.presses).toHaveLength(2);
    expect(mockPay.presses[1].discountCode).toBeUndefined();
    expect(mockPay.presses[1].shownTotalPaise).toBe(130_000);
  });
});
