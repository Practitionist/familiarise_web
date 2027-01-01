/** Taking back a credit on an old sign-in asks to confirm once, then sends the same request again. */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ReverseCreditDialog } from "@/components/dashboard/backoffice/referrals/CreditDialogs";
import type { ReferralCreditItem } from "@/components/dashboard/backoffice/referrals/referral-shared";
import { refuseNextWriteAsStale } from "../fixtures/stale-sign-in";

const credit = {
  id: "credit-1",
  amountPaise: 50_000,
  usedAmountPaise: 12_000,
  remainingAmountPaise: 38_000,
  user: { id: "u-1", name: "Asha", email: "asha@example.test" },
} as ReferralCreditItem;

it("opens the sign-in dialog once and repeats the request", async () => {
  window.matchMedia = ((media: string) => ({
    matches: true,
    media,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  global.fetch = vi.fn(async () => Response.json({}));
  const { signIn, writes } = refuseNextWriteAsStale();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ReverseCreditDialog credit={credit} onClose={() => undefined} />
    </QueryClientProvider>,
  );

  const reason = "given twice by mistake";
  fireEvent.change(screen.getByRole("textbox"), { target: { value: reason } });
  fireEvent.click(screen.getByRole("button", { name: "Take back ₹380" }));

  await waitFor(() => expect(writes).toHaveLength(2));
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([{ reason }, { reason }]);
});
