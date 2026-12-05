/**
 * The recorded earlier price sits struck through beside the current one in the
 * same basis: the cards label both with `productPriceLabel`, and the purchase
 * panel shows both as quoted by `quoteDigitalProductForBuyer`, so GST is
 * included or left out of the two alike.
 */
import { act, render, screen } from "@testing-library/react";

import {
  runAsRegisteredPlatform,
  runAsUnregisteredPlatform,
} from "../fixtures/gst-registered";

const mockList = jest.fn();
jest.mock("@/lib/data/digital-products-public", () => ({
  listPublicDigitalProducts: (query: unknown) => mockList(query),
}));
jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: { user: { findUnique: async () => ({ country: "IN" }) } },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "buyer_1" } } }),
}));
// The expert section reads only `gstRegistered` from the buyer price context.
jest.mock("@/hooks/useCurrency", () => ({
  useCurrency: () => ({ formatPriceExact: String }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));

import { ProductsGrid } from "@/components/explore/ProductsGrid";
import { DigitalProductsSection } from "@/app/explore/experts/[consultantId]/components/DigitalProductsSection";
import { ProductPurchasePanel } from "@/app/explore/products/[slug]/ProductPurchasePanel";
import { BuyerPriceProvider } from "@/components/pricing/BuyerPriceProvider";
import { isPlatformGstRegistered } from "@/lib/pdf/supplier";
import { quoteDigitalProductForBuyer } from "@/lib/payments/pricing/digital-product-price";
import { parseProductsQuery } from "@/lib/explore/products-query";

/** An hour from now: the struck price's deadline in the cases that show it. */
const later = () => new Date(Date.now() + 3_600_000).toISOString();

/** ₹500 now, cut from ₹800. */
const card = (
  struckPricePaise: number | null,
  struckUntil: string | null = struckPricePaise === null ? null : later(),
) => ({
  id: "dp_1",
  slug: "guide-1",
  title: "Guide",
  subtitle: null,
  category: "TEMPLATE" as const,
  pricePaise: 50_000,
  coverImagePath: null,
  fileCount: 2,
  struckPricePaise,
  rating: null,
  struckUntil,
  creator: { kind: "expert", name: "Asha", href: "/explore/experts/c1" },
});
const struckText = (container: HTMLElement) =>
  container.querySelector("s")?.textContent ?? null;

describe.each([
  ["registered", runAsRegisteredPlatform, "₹944.00 incl. GST", "₹944.00"],
  ["unregistered", runAsUnregisteredPlatform, "₹800.00", "₹800.00"],
])(
  "on a GST-%s platform",
  (_name, platform, cardEarlier: string, panelEarlier: string) => {
    platform();

    it("labels the struck price on both cards as their current price is labelled", async () => {
      mockList.mockResolvedValue({
        items: [card(80_000)],
        total: 1,
        page: 1,
        perPage: 24,
      });
      const grid = render(
        await ProductsGrid({ query: parseProductsQuery({}) }),
      );
      expect(struckText(grid.container)).toBe(cardEarlier);
      expect(screen.getByText("Earlier price:", { exact: false })).toBeTruthy();
      expect(screen.getByText("Current price:", { exact: false })).toBeTruthy();
      grid.unmount();

      const section = render(
        <BuyerPriceProvider gstRegistered={isPlatformGstRegistered()}>
          <DigitalProductsSection products={[card(80_000)]} />
        </BuyerPriceProvider>,
      );
      expect(struckText(section.container)).toBe(cardEarlier);
      section.unmount();

      const plain = render(
        <BuyerPriceProvider gstRegistered={isPlatformGstRegistered()}>
          <DigitalProductsSection products={[card(null)]} />
        </BuyerPriceProvider>,
      );
      expect(struckText(plain.container)).toBeNull();
      expect(screen.queryByText("Earlier price:", { exact: false })).toBeNull();
    });

    it("quotes the panel's struck price as the buyer's total, and keeps the breakdown on the current price", async () => {
      const quote = await quoteDigitalProductForBuyer({
        pricePaise: 50_000,
        buyerId: "buyer_1",
      });
      const earlier = await quoteDigitalProductForBuyer({
        pricePaise: 80_000,
        buyerId: "buyer_1",
      });
      const { container } = render(
        <ProductPurchasePanel
          productId="dp_1"
          slug="guide-1"
          title="Guide"
          quote={quote}
          earlierTotalPaise={earlier.totalPaise}
          earlierUntil={later()}
          viewer={{ kind: "buyer" }}
        />,
      );
      expect(struckText(container)).toBe(panelEarlier);
      expect(
        screen.getByText("Lowest price in the 30 days before this reduction."),
      ).toBeTruthy();
      expect(
        screen.queryByText(
          quote.taxPaise ? "₹500.00 + ₹90.00 GST" : "No GST applies",
        ),
      ).toBeTruthy();
    });
  },
);

describe("the struck price's deadline in the browser", () => {
  const deadline = Date.parse("2026-12-05T12:00:00Z");
  const sectionAt = (struckUntil: string) =>
    render(
      <BuyerPriceProvider gstRegistered={false}>
        <DigitalProductsSection products={[card(80_000, struckUntil)]} />
      </BuyerPriceProvider>,
    );
  afterEach(() => jest.useRealTimers());

  it("drops the earlier price from a card still open when its deadline passes", () => {
    jest.useFakeTimers({ now: deadline - 60_000 });
    const { container } = sectionAt(new Date(deadline).toISOString());
    expect(struckText(container)).toBe("₹800.00");
    act(() => {
      jest.advanceTimersByTime(60_000);
    });
    expect(struckText(container)).toBeNull();
    expect(screen.getByText("₹500.00")).toBeTruthy();
  });

  it("shows no earlier price on a page rendered before its deadline and opened after it", () => {
    jest.useFakeTimers({ now: deadline + 1_000 });
    const { container } = sectionAt(new Date(deadline).toISOString());
    expect(struckText(container)).toBeNull();
  });

  it("drops the panel's earlier price and its note once the deadline has passed", () => {
    jest.useFakeTimers({ now: deadline + 1_000 });
    const { container } = render(
      <ProductPurchasePanel
        productId="dp_1"
        slug="guide-1"
        title="Guide"
        quote={{ basePaise: 50_000, taxPaise: 0, totalPaise: 50_000 }}
        earlierTotalPaise={80_000}
        earlierUntil={new Date(deadline).toISOString()}
        viewer={{ kind: "buyer" }}
      />,
    );
    expect(struckText(container)).toBeNull();
    expect(
      screen.queryByText("Lowest price in the 30 days before this reduction."),
    ).toBeNull();
  });
});
