/**
 * Opening a 1:1 checkout for a time the buyer already holds sends them to their own
 * open payment; only a time someone else holds is answered as no longer available.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const { toast, router, order } = vi.hoisted(() => ({
  toast: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
  order: { paymentId: null as string | null },
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => router,
}));
vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  useSession: () => ({ data: null }),
}));

import { useConsultationCheckout } from "@/app/checkout/plans/adapters/use-consultation-checkout";
import { checkoutSchema } from "@/schemas/checkout";

const PLAN = "0196f0a0-0000-7000-8000-000000000001";
const EXPERT = "0196f0a0-0000-7000-8000-000000000002";
const startsAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
startsAt.setUTCMinutes(0, 0, 0);
const params = {
  availabilityWindowWeeklyId: "0196f0a0-0000-7000-8000-000000000003",
  startsAt: startsAt.toISOString(),
  endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000).toISOString(),
};

const asked: unknown[] = [];
beforeEach(() => {
  asked.length = 0;
  globalThis.localStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/checkout/own-open-order") {
      asked.push(JSON.parse(String(init?.body)));
      return Response.json({ ...order, heldCreditsPaise: 0 });
    }
    if (url.startsWith("/api/plans/consultations/")) {
      return Response.json({
        data: {
          id: PLAN,
          expertProfile: { id: EXPERT, user: { name: "Asha Rao" } },
        },
      });
    }
    // The grid offers nothing: the time is held.
    return Response.json({ data: {} });
  });
});

const openCheckout = () =>
  renderHook(() => useConsultationCheckout(PLAN, params), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        {children}
      </QueryClientProvider>
    ),
  });

it("goes to the buyer's own open payment for a time they hold", async () => {
  order.paymentId = "pay-1";
  openCheckout();

  await waitFor(() =>
    expect(router.replace).toHaveBeenCalledWith("/checkout/pay/pay-1"),
  );
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "You're already holding this time" }),
  );
  expect(router.push).not.toHaveBeenCalled();
  expect(checkoutSchema.safeParse(asked[0]).success).toBe(true);
});

it("sends the buyer back to the grid when someone else holds it", async () => {
  order.paymentId = null;
  openCheckout();

  await waitFor(() => expect(router.push).toHaveBeenCalled());
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "That time is no longer available — pick another.",
    }),
  );
  expect(router.replace).not.toHaveBeenCalled();
});
