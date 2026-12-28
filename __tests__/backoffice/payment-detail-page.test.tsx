/**
 * @vitest-environment jsdom
 */

/**
 * A payment's page: its three ids with copy buttons and the Razorpay link,
 * where its money went from the rows it left behind, and who may refund.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockSurfaces: "all" | string[] = vi.hoisted(() => "all");
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/payments/pay-row-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: (surface: string) =>
        mockSurfaces === "all" || mockSurfaces.includes(surface),
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { PaymentDetailPage } from "../../components/dashboard/shared/PaymentDetailPage";

const PAYMENT_ID = "0199a1b2-0000-7000-8000-000000000001";

const bare = {
  id: PAYMENT_ID,
  amountPaise: 118_000,
  originalAmountPaise: 100_000,
  taxAmountPaise: 0,
  welcomeDiscountPaise: null,
  legs: [],
  currency: "INR",
  description: null,
  receiptUrl: null,
  paymentMethod: "CARD",
  paymentIntent: "order_Q1w2e3r4t5y6u7",
  gatewayPaymentId: null,
  paymentGateway: "RAZORPAY",
  paymentStatus: "PENDING",
  isMockPayment: false,
  expiresAt: null,
  capturedAt: null,
  createdAt: "2026-12-09T04:00:00.000Z",
  user: { id: "user-1", name: "Priya Anderson", email: "priya@example.test" },
  appointment: { id: "appt-1", appointmentType: "CONSULTATION" },
  booking: { id: "appt-1", type: "CONSULTATION", title: "Career coaching" },
  discountCode: null,
  refunds: [],
  disputes: [],
  consumerInvoice: null,
  earnings: [],
  digitalProductPurchase: null,
};

const settled = {
  ...bare,
  taxAmountPaise: 18_000,
  gatewayPaymentId: "pay_Q1w2e3r4t5y6u7",
  paymentStatus: "SUCCEEDED",
  capturedAt: "2026-12-09T04:01:00.000Z",
  legs: [
    { source: "CARD", amountPaise: 108_000 },
    { source: "REFERRAL_CREDIT", amountPaise: 10_000 },
  ],
  earnings: [
    {
      id: "earn-1",
      expertProfileId: "expert-profile-1",
      expertSharePaise: 80_000,
      platformFeePaise: 20_000,
      status: "PAID",
      expert: { id: "user-2", name: "Vikram Shah", email: "v@example.test" },
      payout: { id: "payout-1", status: "COMPLETED" },
    },
  ],
  consumerInvoice: {
    id: "inv-1",
    invoiceNumber: "FAM/26-27/000123",
    issuedAt: "2026-12-09T04:02:00.000Z",
    creditNotes: [
      {
        id: "cn-1",
        creditNoteNumber: "FAM/CN/26-27/000007",
        totalPaise: 59_000,
        issuedAt: "2026-12-10T04:00:00.000Z",
      },
    ],
  },
  refunds: [
    {
      id: "refund-row-1",
      refundId: "rfnd_Q1w2e3r4t5y6u7",
      amountPaise: 59_000,
      currency: "INR",
      status: "SUCCEEDED",
      reason: "admin refund: half the session was missed",
      paymentGateway: "RAZORPAY",
      createdAt: "2026-12-10T03:00:00.000Z",
    },
  ],
};

const originalFetch = global.fetch;
function renderPayment(body: unknown) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => body,
  }) as unknown as typeof fetch;
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PaymentDetailPage paymentId={PAYMENT_ID} />
    </QueryClientProvider>,
  );
}

/** The `<dd>` beside a `<dt>` of this label, inside the named section. */
function fact(section: string, label: string): HTMLElement {
  const heading = screen.getByRole("heading", { name: section });
  const region = heading.closest("section");
  if (!region) throw new Error(`No section ${section}`);
  const term = within(region).getByText(label, { selector: "dt" });
  const value = term.nextElementSibling;
  if (!(value instanceof HTMLElement)) throw new Error(`No value for ${label}`);
  return value;
}
const labelsIn = (section: string) =>
  [
    ...(screen
      .getByRole("heading", { name: section })
      .closest("section")
      ?.querySelectorAll("dt") ?? []),
  ].map((dt) => dt.textContent);

beforeEach(() => {
  mockSurfaces = "all";
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the ids block", () => {
  it("shows the order id, the payment id with its Razorpay link, and the record id, each with a copy button", async () => {
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Ids" });
    expect(labelsIn("Ids")).toEqual(["Order id", "Payment id", "Record id"]);

    expect(fact("Ids", "Order id").textContent).toContain(
      "order_Q1w2e3r4t5y6u7",
    );
    expect(
      within(fact("Ids", "Order id")).getByRole("button", {
        name: "Copy order id",
      }),
    ).toBeInTheDocument();

    const payId = fact("Ids", "Payment id");
    expect(payId.textContent).toContain("pay_Q1w2e3r4t5y6u7");
    expect(
      within(payId).getByRole("button", { name: "Copy payment id" }),
    ).toBeInTheDocument();
    const razorpay = within(payId).getByRole("link", {
      name: /Open in Razorpay/,
    });
    expect(razorpay).toHaveAttribute(
      "href",
      "https://dashboard.razorpay.com/app/payments/pay_Q1w2e3r4t5y6u7",
    );
    expect(razorpay).toHaveAttribute("target", "_blank");
    expect(razorpay.getAttribute("rel")).toContain("noopener");

    expect(fact("Ids", "Record id").textContent).toContain(PAYMENT_ID);
    expect(
      within(fact("Ids", "Record id")).getByRole("button", {
        name: "Copy record id",
      }),
    ).toBeInTheDocument();
  });

  it("has no payment id line and no Razorpay link before a capture", async () => {
    renderPayment(bare);
    await screen.findByRole("heading", { name: "Ids" });
    expect(labelsIn("Ids")).toEqual(["Order id", "Record id"]);
    expect(screen.queryByRole("link", { name: /Razorpay/ })).toBeNull();
  });

  it("never says Payment Intent, Stripe or door", async () => {
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Ids" });
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/payment intent/i);
    expect(text).not.toContain("Stripe");
    expect(text).not.toMatch(/\bdoors?\b/i);
    expect(text).not.toContain("Consultant");
  });
});

describe("Where the money went", () => {
  it("shows only the price and the charge for a captured payment that left no other rows", async () => {
    renderPayment({ ...bare, paymentStatus: "SUCCEEDED" });
    await screen.findByRole("heading", { name: "Where the money went" });
    expect(labelsIn("Where the money went")).toEqual(["Price", "Charged"]);
    expect(fact("Where the money went", "Price").textContent).toBe("₹1,000.00");
    expect(fact("Where the money went", "Charged").textContent).toBe(
      "₹1,180.00",
    );
    expect(screen.queryByText(/No money moved/)).toBeNull();
  });

  it.each(["PENDING", "EXPIRED", "FAILED"])(
    "says no money moved for a %s payment, and shows what was asked without a charge",
    async (paymentStatus) => {
      renderPayment({
        ...bare,
        paymentStatus,
        taxAmountPaise: 18_000,
        // The legs an order plans are not money paid until it is captured.
        legs: [{ source: "CARD", amountPaise: 118_000 }],
      });
      const heading = await screen.findByRole("heading", {
        name: "Where the money went",
      });
      expect(
        within(heading.closest("section") ?? document.body).getByText(
          "No money moved: this payment was not completed.",
        ),
      ).toBeInTheDocument();
      expect(labelsIn("Where the money went")).toEqual(["Price", "GST"]);
      expect(fact("Where the money went", "Price").textContent).toBe(
        "₹1,000.00",
      );
      expect(fact("Where the money went", "GST").textContent).toBe("₹180.00");
    },
  );

  it("adds a line for each kind of row the payment has, with its links", async () => {
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Where the money went" });
    const section = "Where the money went";
    expect(labelsIn(section)).toEqual([
      "Price",
      "GST",
      "Charged",
      "Paid with",
      "Expert earning",
      "Invoice",
      "Refunds",
      "Credit notes",
    ]);
    expect(fact(section, "GST").textContent).toBe("₹180.00");
    expect(fact(section, "Paid with").textContent).toContain(
      "Card or UPI ₹1,080.00",
    );
    expect(fact(section, "Paid with").textContent).toContain(
      "Referral credit ₹100.00",
    );

    const earning = within(fact(section, "Expert earning"));
    expect(earning.getByRole("link", { name: "₹800.00" })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/payouts?tab=earnings&expertProfileId=expert-profile-1",
    );
    expect(earning.getByRole("link", { name: "Vikram Shah" })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-2",
    );
    expect(earning.getByText(/Platform fee ₹200\.00/)).toBeInTheDocument();
    expect(earning.getByRole("link", { name: "Payout" })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/payouts?status=all&q=payout-1",
    );
    expect(earning.getByText("payout-1")).toBeInTheDocument();

    expect(
      within(fact(section, "Invoice")).getByRole("link", {
        name: "FAM/26-27/000123",
      }),
    ).toHaveAttribute("href", `/api/payments/${PAYMENT_ID}/invoice/pdf`);

    const refunds = within(fact(section, "Refunds"));
    expect(refunds.getByRole("link", { name: "₹590.00" })).toHaveAttribute(
      "href",
      "/dashboard/admin/money/refunds?tab=all&q=rfnd_Q1w2e3r4t5y6u7",
    );
    expect(
      refunds.getByText("admin refund: half the session was missed"),
    ).toBeInTheDocument();

    expect(
      within(fact(section, "Credit notes")).getByRole("link", {
        name: "FAM/CN/26-27/000007",
      }),
    ).toHaveAttribute(
      "href",
      `/api/payments/${PAYMENT_ID}/credit-note/cn-1/pdf`,
    );
  });
});

describe("links and actions", () => {
  it("opens the trace, the booking, the payer and the expert", async () => {
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Who and what" });
    fireEvent.keyDown(screen.getByRole("button", { name: "More actions" }), {
      key: "Enter",
    });
    expect(
      screen.getByRole("menuitem", { name: "Follow the money and events" }),
    ).toHaveAttribute("href", expect.stringContaining(PAYMENT_ID));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    const who = "Who and what";
    expect(
      within(fact(who, "Booking")).getByRole("link", {
        name: "Career coaching",
      }),
    ).toHaveAttribute("href", "/dashboard/admin/appointments/appt-1");
    expect(within(fact(who, "Payer")).getByRole("link")).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-1",
    );
    expect(within(fact(who, "Expert")).getByRole("link")).toHaveAttribute(
      "href",
      "/dashboard/admin/users/user-2",
    );
  });

  it("gives an admin the refund button on a captured payment", async () => {
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Ids" });
    expect(
      screen.getByRole("button", { name: "Issue refund" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Refund through a case" }),
    ).toBeNull();
  });

  it("sends staff to the payer's support cases instead of a refund button", async () => {
    mockSurfaces = [
      "payments.read",
      "refunds.read",
      "supportRefunds.executeBounded",
    ];
    renderPayment(settled);
    await screen.findByRole("heading", { name: "Ids" });
    expect(screen.queryByRole("button", { name: "Issue refund" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Refund through a case" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/admin/support?view=all&q=priya%40example.test",
    );
    // Without the surfaces, the people and the earnings are named but not linked.
    expect(
      within(fact("Who and what", "Payer")).queryByRole("link"),
    ).toBeNull();
    expect(
      within(fact("Where the money went", "Expert earning")).queryByRole(
        "link",
      ),
    ).toBeNull();
  });
});
