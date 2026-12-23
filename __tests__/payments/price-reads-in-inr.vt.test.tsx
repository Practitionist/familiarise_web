/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  BuyerPrice,
  BuyerPriceProvider,
} from "@/components/pricing/BuyerPriceProvider";

describe("buyer price currency", () => {
  const fetchMock = vi.fn(async function () {
    return {
      ok: true,
      json: async () => ({ rate: 0.012, currency: "USD", symbol: "$" }),
    };
  });

  beforeEach(() => {
    fetchMock.mockClear();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    // A browser that once picked a display currency still holds the key.
    localStorage.setItem("preferred-currency", "USD");
  });
  afterEach(() => localStorage.clear());

  it("reads in INR whatever the browser stored, and fetches no rate", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BuyerPriceProvider gstRegistered={false}>
          <BuyerPrice paise={150_000} />
        </BuyerPriceProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("₹1,500")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a price with paise exactly, never rounded to a rupee", () => {
    render(
      <BuyerPriceProvider gstRegistered={false}>
        <BuyerPrice paise={149_950} />
      </BuyerPriceProvider>,
    );

    expect(screen.getByText("₹1,499.50")).toBeTruthy();
  });
});
