/**
 * A buyer who holds a class or webinar seat at the picked time must tick the
 * box before Pay goes on, and the checkout then says so to the server. Any
 * other booking of theirs offers no box.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/auth-client", async (original) => ({
  ...(await original<typeof import("@/lib/auth-client")>()),
  useSession: () => ({
    data: { user: { id: "u-1", timezone: "Asia/Kolkata" } },
  }),
}));

import { useConsultationCheckout } from "@/app/checkout/plans/adapters/use-consultation-checkout";

const startsAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
startsAt.setUTCMinutes(0, 0, 0);
const time = {
  startsAt: startsAt.toISOString(),
  endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000).toISOString(),
};
const PLAN = "0196f0a0-0000-7000-8000-000000000001";
let isSeat = true;

beforeEach(() => {
  toast.mockReset();
  globalThis.localStorage.clear();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "/api/checkout/buyer-clashes") {
      const own = { appointmentId: "apt-9", ...time, isSeat };
      return Response.json({ clashes: [{ ...time, own }] });
    }
    if (url.startsWith("/api/plans/consultations/")) {
      return Response.json({
        data: {
          id: PLAN,
          expertProfile: { id: "ep-1", user: { name: "Asha Rao" } },
        },
      });
    }
    return Response.json({}, { status: 500 });
  });
});

let pay: () => unknown;
let sent: unknown;
function Page() {
  const checkout = useConsultationCheckout(PLAN, {
    availabilityWindowWeeklyId: "0196f0a0-0000-7000-8000-000000000003",
    ...time,
  });
  pay = () => checkout.beforePay?.();
  sent = checkout.checkoutPlanFields;
  return <>{checkout.detailRows}</>;
}
const open = () =>
  render(<Page />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        {children}
      </QueryClientProvider>
    ),
  });

it("asks for the tick before Pay, then sends the buyer's answer", async () => {
  isSeat = true;
  open();
  const box = await screen.findByRole("checkbox", {
    name: /Book this session as well/,
  });
  expect(pay()).toBe(false);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Confirm the overlap first" }),
  );
  expect(sent).not.toHaveProperty("acceptSeatClash");

  fireEvent.click(box);
  await waitFor(() => expect(sent).toMatchObject({ acceptSeatClash: true }));
  expect(pay()).toBe(true);
});

it("offers no box over a booking that is not a seat", async () => {
  isSeat = false;
  open();
  await screen.findByText(/You already have a session booked/);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(sent).not.toHaveProperty("acceptSeatClash");
});
