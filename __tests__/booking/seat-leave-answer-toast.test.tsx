/**
 * A class exit's success toast says what the participant DELETE answered: the
 * refund that started, that support sizes it, or that there is nothing to
 * refund. The exit goes through the callout's real confirm and `sendSeatLeave`,
 * with the route's answer as the DELETE's body.
 */

import { expect, it, vi } from "vitest";
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/use-toast", () => ({
  toast: (t: unknown) => mockToast(t),
}));

import { waitFor } from "@testing-library/react";
import {
  confirmClassExit,
  openClassExit,
} from "../fixtures/class-exit-callout";

const preview = {
  seated: true,
  refused: false,
  message: null,
  estimatedRefundPaise: 0,
  remainingSessions: 7,
  currency: "INR",
  freeBooking: false,
  paid: true,
  creditRestoresInFull: false,
  supportDecides: false,
  leaveRule: null,
};

/** Exits the class through the callout's confirm; the DELETE answers `answer`. */
async function exitAnswered(answer: unknown, shown = preview) {
  globalThis.fetch = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => (init?.method === "DELETE" ? answer : shown),
    }),
  ) as unknown as typeof fetch;
  mockToast.mockReset();
  openClassExit(mockToast);
  await confirmClassExit();
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  return mockToast.mock.calls.map(([t]) => t);
}

it.each([
  [
    "support sizes a part-delivered credit seat",
    { removed: true, refund: null, supportReason: "PARTIAL_CREDIT" },
    { ...preview, supportDecides: true },
    "You paid with credits, and credits for part of a class can't be returned automatically, so our support team will return the credits for the sessions you haven't had.",
  ],
  [
    "nothing is refunded",
    {
      removed: true,
      refund: { amountRefundedPaise: 0, refundPct: 0, rail: null },
    },
    preview,
    "There is nothing to refund for this seat under the cancellation policy.",
  ],
  [
    "a refund started",
    {
      removed: true,
      refund: { amountRefundedPaise: 70_000, refundPct: 70, rail: "GATEWAY" },
    },
    { ...preview, estimatedRefundPaise: 70_000 },
    "₹700.00 (70% of the seat) is on its way back to you. It reaches you in 5–7 working days.",
  ],
])("an exit where %s says so", async (_case, answer, shown, sentence) => {
  expect(await exitAnswered(answer, shown)).toEqual([
    { title: "You left the series", description: sentence },
  ]);
});
