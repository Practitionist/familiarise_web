/** The buyer's offers on the checkout: what the page knows once a refresh of them fails. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useReferralPricing } from "@/app/checkout/plans/useReferralPricing";

const pricing = vi.hoisted(() => ({ value: {} as unknown }));
vi.mock("@/lib/referrals/promo-math", () => ({
  referralPricingSchema: { parse: () => pricing.value },
}));

afterEach(() => vi.unstubAllGlobals());

describe("the buyer's offers", () => {
  it("read as failed, with a retry, when a refresh after they loaded fails", async () => {
    pricing.value = { creditCapPaise: 50_000 };
    const fetchMock = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useReferralPricing("expert-1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(result.current.status).toBe("failed"));

    await act(async () => {
      await result.current.retry();
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
  });
});
