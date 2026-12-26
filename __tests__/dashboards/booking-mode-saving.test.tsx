/**
 * @vitest-environment jsdom
 */

/** A booking switch saves only itself; a refused one flips back. The limits wait for Save changes. */

import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TExpertProfile } from "@/types/expert";

const toast = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { expertProfileId: "ep-1" } } }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import { BookingRequestsForm } from "@/app/dashboard/expert/[expertId]/(features)/settings/booking/BookingRequestsForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const expert = {
  id: "ep-1",
  bookingMode: "INSTANT",
  isAcceptingRequests: true,
  maxOpenRequests: null,
  maxActivePlanClients: null,
} as unknown as TExpertProfile;

it("saves the switch alone, flips back when refused, and keeps typed limits for the save bar", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const patches: unknown[] = [];
  let refuse: () => void = () => {};
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") return new Promise(() => {});
      patches.push(JSON.parse(String(init.body)));
      return new Promise((resolve) => {
        refuse = () =>
          resolve(
            new Response(JSON.stringify({ error: "Not now" }), {
              status: 400,
              headers: { "content-type": "application/json" },
            }),
          );
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BookingRequestsForm expert={expert} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Limit open requests to"), {
    target: { value: "4" },
  });
  const taking = screen.getByRole("switch", {
    name: "Taking new 1:1 bookings and trials",
  });
  fireEvent.click(taking);

  await waitFor(() => expect(taking).not.toBeChecked());
  expect(patches).toEqual([
    {
      set: { isAcceptingRequests: false },
      expect: { isAcceptingRequests: true },
    },
  ]);
  refuse();
  await waitFor(() => expect(taking).toBeChecked());
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({ variant: "destructive" }),
  );
  expect(screen.getByLabelText("Limit open requests to")).toHaveValue(4);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
});
