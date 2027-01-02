/**
 * A paid product's Buy button waits for the refund-window acknowledgement and
 * sends it, with the total on the button, in the body the purchase route parses; a free claim asks nothing.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { purchaseDigitalProductSchema } from "@/schemas/digital-products";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "buyer_1" } } }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
vi.mock("@/app/checkout/plans/utils", () => ({
  // The payment window never opens here; the request body is what is pinned.
  loadScript: async () => false,
  reportPaymentsError: vi.fn(),
}));
const mockFetch = vi.hoisted(() =>
  vi.fn(async function (_url: string, _init?: RequestInit) {
    return {
      ok: true,
      status: 201,
      json: async () => ({
        data: {
          purchaseId: "dpp_1",
          orderId: "order_1",
          amount: 59_000,
          currency: "INR",
        },
      }),
    };
  }),
);
vi.mock("@/lib/auth/identity-header", () => ({
  fetchWithIdentity: (url: string, init?: RequestInit) => mockFetch(url, init),
}));

import { ProductPurchasePanel } from "@/app/explore/products/[slug]/ProductPurchasePanel";

const ACK =
  "I understand the refund window ends when I first play or download a file";
const quote = { basePaise: 50_000, taxPaise: 9_000, totalPaise: 59_000 };

it("holds Buy until the box is ticked, then sends the acknowledgement and the total on the button", async () => {
  render(
    <ProductPurchasePanel
      productId="dp_1"
      slug="guide-1"
      title="Guide"
      quote={quote}
      viewer={{ kind: "buyer" }}
    />,
  );
  const buy = screen.getByRole("button", { name: /Buy for/ });
  expect(buy).toHaveProperty("disabled", true);
  expect(
    screen.getByText("Refundable until you first play or download a file.", {
      exact: false,
    }),
  ).toBeTruthy();

  fireEvent.click(screen.getByLabelText(ACK));
  expect(buy).toHaveProperty("disabled", false);
  fireEvent.click(buy);
  await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
  const [url, init] = mockFetch.mock.calls[0];
  expect(url).toBe("/api/digital-products/dp_1/purchase");
  expect(
    purchaseDigitalProductSchema.parse(JSON.parse(String(init?.body))),
  ).toEqual({ refundWindowAcknowledged: true, shownTotalPaise: 59_000 });
});

it("asks a free claim for no acknowledgement", () => {
  render(
    <ProductPurchasePanel
      productId="dp_1"
      slug="guide-1"
      title="Guide"
      quote={null}
      viewer={{ kind: "buyer" }}
    />,
  );
  expect(screen.queryByLabelText(ACK)).toBeNull();
  expect(screen.getByRole("button", { name: "Get for free" })).toHaveProperty(
    "disabled",
    false,
  );
});

it("names the members-only refusal instead of saying the product is not available", async () => {
  mockFetch.mockResolvedValueOnce({
    ok: false,
    status: 403,
    json: async () => ({
      error: "This product is not available",
      code: "ORG_MEMBERSHIP_REQUIRED",
    }),
  } as unknown as Awaited<ReturnType<typeof mockFetch>>);
  render(
    <ProductPurchasePanel
      productId="dp_1"
      slug="guide-1"
      title="Guide"
      quote={null}
      viewer={{ kind: "buyer" }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Get for free" }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({
      title: "You're not an active member",
      description:
        "This product is sold only to the organisation's active members.",
      variant: "destructive",
    }),
  );
});

it("tells an off-sale product's own seller that no one can buy it, with no price", () => {
  render(
    <ProductPurchasePanel
      productId="dp_1"
      slug="guide-1"
      title="Guide"
      quote={quote}
      viewer={{ kind: "owner", onSale: false }}
    />,
  );
  expect(
    screen.getByText(
      "This product is not on sale, so no one can buy it here. Buyers who hold it keep their files.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/₹/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});
