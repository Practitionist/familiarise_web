/**
 * A cancel that meets someone else changing the booking (an expert approving it
 * by hand) reloads the booking and says to look at it before cancelling.
 */
import { expect, it, vi } from "vitest";
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ learnerId: "learner-1" }),
  useRouter: () => ({ push: vi.fn() }),
}));

import { useEventActions } from "@/components/appointments/learner/useEventActions";

/** What the learner reads once their cancel answered `refund`. */
async function toastAfter(refund: object) {
  globalThis.fetch = vi.fn(async () =>
    Response.json({ refund }),
  ) as unknown as typeof fetch;
  toast.mockClear();
  const { result } = renderHook(
    () =>
      useEventActions({
        appointmentId: "appt-1",
        rawOccurrences: [],
        title: "Career call",
        expert: "Asha",
        type: "Consultation",
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={new QueryClient()}>
          {children}
        </QueryClientProvider>
      ),
    },
  );
  act(() => result.current.handleCancelClick());
  await act(async () => {
    await result.current.handleCancelConfirm();
  });
  return toast.mock.calls.at(-1)?.[0].description;
}

it.each([
  [
    { cancelledPaise: 131_924, leftToPayPaise: 0 },
    "You no longer need to pay your extra charge of ₹1,319.24.",
  ],
  [
    { cancelledPaise: 65_962, leftToPayPaise: 65_962 },
    "₹659.62 of your extra charge is cancelled, and ₹659.62 is left to pay.",
  ],
])(
  "a learner who had not paid reads what they no longer owe",
  async (unpaidCharge, words) => {
    expect(
      await toastAfter({
        amountRefundedPaise: 0,
        refundPct: 100,
        status: "REFUNDED",
        rail: "GATEWAY",
        unpaidCharge,
      }),
    ).toContain(words);
  },
);

it("a busy booking is reloaded and the learner is asked to look first", async () => {
  globalThis.fetch = vi.fn(async () =>
    Response.json(
      {
        error:
          "This appointment is being updated. Please try again in a moment.",
        code: "APPOINTMENT_BUSY",
      },
      { status: 423 },
    ),
  ) as unknown as typeof fetch;
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const { result } = renderHook(
    () =>
      useEventActions({
        appointmentId: "appt-1",
        rawOccurrences: [],
        title: "Career call",
        expert: "Asha",
        type: "Consultation",
      }),
    {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
  act(() => result.current.handleCancelClick());

  await act(async () => {
    expect(await result.current.handleCancelConfirm()).toBe(true);
  });

  expect(toast).toHaveBeenCalledWith({
    title: "Not cancelled",
    description:
      "This booking is being changed right now, and a session time may have been set. Check it, then cancel again if you still want to.",
  });
  expect(result.current.showCancelDialog).toBe(false);
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ["appointment-detail", "appt-1"],
  });
});
