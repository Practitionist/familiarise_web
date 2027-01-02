/**
 * The buyer's own held seat counts as taken. Opening a full webinar or class
 * checkout sends its holder to their open payment; a page they are already
 * paying on stays; anyone else reads full, and learns nothing of who holds it.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast, router, order, taken } = vi.hoisted(() => ({
  toast: vi.fn(),
  router: { push: vi.fn(), replace: vi.fn() },
  order: { paymentId: null as string | null },
  taken: { seats: 0 },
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

import { useClassCheckout } from "@/app/checkout/plans/adapters/use-class-checkout";
import { useWebinarCheckout } from "@/app/checkout/plans/adapters/use-webinar-checkout";
import { checkoutSchema } from "@/schemas/checkout";

const PLAN = "0196f0a0-0000-7000-8000-000000000001";
const EVENT = "0196f0a0-0000-7000-8000-000000000002";
const DAY = 86_400_000;

/** A one-seat event, as the public plan read returns it. */
const plan = () => {
  const event = {
    id: EVENT,
    status: "SCHEDULED",
    deletedAt: null,
    maxParticipants: null,
    schedulingPeriodStartsAt: null,
    appointment: {
      id: "appt-1",
      _count: { participants: taken.seats },
      occurrences: [
        {
          id: "s-1",
          ordinal: 1,
          startsAt: new Date(Date.now() + 5 * DAY).toISOString(),
          endsAt: new Date(Date.now() + 5 * DAY + 3_600_000).toISOString(),
          completionStatus: "SCHEDULED",
          isTentative: false,
          deletedAt: null,
        },
      ],
    },
  };
  return {
    id: PLAN,
    title: "Career planning",
    pricePaise: 50_000,
    maxParticipants: 1,
    totalSessions: 1,
    sessionsPerWeek: 1,
    durationInMonths: 1,
    lateJoinUntilSession: null,
    expertProfile: { id: "expert-1", user: { name: "Asha Rao" } },
    webinars: [event],
    classes: [event],
  };
};

const asked: unknown[] = [];
beforeEach(() => {
  asked.length = 0;
  taken.seats = 1;
  order.paymentId = null;
  toast.mockReset();
  router.replace.mockReset();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/checkout/own-open-order") {
      asked.push(JSON.parse(String(init?.body)));
      return Response.json({ ...order, heldCreditsPaise: 0 });
    }
    return url.startsWith("/api/plans/")
      ? Response.json({ data: plan() })
      : Response.json({ data: [] });
  });
});

describe.each([
  ["webinar", useWebinarCheckout],
  ["class", useClassCheckout],
])("a full %s checkout", (kind, useCheckout) => {
  const open = () => {
    const client = new QueryClient();
    const page = renderHook(() => useCheckout(PLAN, { eventId: EVENT }), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    return { client, page };
  };
  const readsFull = (now: ReturnType<typeof useWebinarCheckout>) =>
    now.soldOut || !!now.error;

  it("goes to the buyer's own open payment", async () => {
    order.paymentId = "pay-1";
    const { page } = open();

    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/checkout/pay/pay-1"),
    );
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "You're already holding a seat" }),
    );
    // No "sold out" flash on the way.
    expect(page.result.current.isLoading).toBe(true);
    expect(checkoutSchema.safeParse(asked[0]).success).toBe(true);
  });

  it("reads full for anyone else", async () => {
    const { page } = open();

    await waitFor(() => expect(page.result.current.isLoading).toBe(false));
    expect(readsFull(page.result.current)).toBe(true);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("stays on the page once the buyer started paying there, and lets them retry", async () => {
    taken.seats = 0;
    const { client, page } = open();
    await waitFor(() => expect(page.result.current.isLoading).toBe(false));
    expect(await act(async () => page.result.current.beforePay?.())).toBe(true);

    // Their own hold now fills it, and the page reads the seats again.
    taken.seats = 1;
    order.paymentId = "pay-1";
    await act(async () => {
      await client.refetchQueries({ queryKey: ["checkout-plan"] });
    });

    expect(router.replace).not.toHaveBeenCalled();
    expect(readsFull(page.result.current)).toBe(false);
    expect(page.result.current.isLoading).toBe(false);
    expect(page.result.current.checkoutPlanFields).not.toBeNull();
    expect(await act(async () => page.result.current.beforePay?.())).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });
});
