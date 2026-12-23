/**
 * Through the query container, a PENDING earnings row renders "available on
 * <date>" from its `holdUntilAt`, by `earnings-state.ts` and no inline rule.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../../components/payouts/IndiaOnlyPayoutNotice", () => ({
  IndiaOnlyPayoutNotice: () => null,
}));
// The panel refetches only for the profile owner (the route is session-scoped).
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({ data: { user: { expertProfileId: "c_1" } } }),
}));

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { EarningsSummaryPanel } from "../../app/dashboard/consultant/[consultantId]/(features)/earnings/EarningsSummaryPanel";

const AT = "2026-09-19T12:00:00.000Z";

const response = {
  summary: {
    expertProfileId: "cp_1",
    totalEarnings: 1000,
    pendingEarnings: 1000,
    readyEarnings: 0,
    batchedEarnings: 0,
    paidEarnings: 0,
    heldEarnings: 0,
    pendingTrustEarnings: 0,
  },
  eligibility: {
    expertProfileId: "cp_1",
    isEligible: false,
    readyAmount: 0,
    minimumAmount: 50000,
    hasPayoutAccount: true,
  },
  earnings: [
    {
      id: "earn_1",
      expertProfileId: "cp_1",
      paymentId: "pay_1",
      payoutId: null,
      grossAmountPaise: 1200,
      platformFeePaise: 200,
      expertSharePaise: 1000,
      refundedSharePaise: 0,
      role: "OWNER",
      shareBps: 10000,
      status: "PENDING",
      // A future hold; a matured one reads "releasing shortly".
      holdUntilAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      paidAt: null,
      preHoldStatus: null,
      holds: [],
      currency: "INR",
      createdAt: AT,
      updatedAt: AT,
      title: "Career coaching",
      sponsorOrgName: null,
      payment: {
        id: "pay_1",
        amountPaise: 1200,
        originalAmountPaise: 1200,
        currency: "INR",
        createdAt: AT,
        paymentMethod: "CARD",
        organizationId: null,
        organization: null,
        legs: [],
        appointment: { id: "appt_1", appointmentType: "CONSULTATION" },
      },
      payout: null,
    },
  ],
  payouts: [],
  totals: { available: 0, pending: 1000, paidOut: 0 },
  pagination: { total: 1, limit: 200, offset: 0, hasMore: false },
  livePayoutsEnabled: false,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  // The Activity tab also reads its "When you get paid" schedule.
  global.fetch = vi.fn(async function (url: string) {
    return {
      ok: true,
      json: async () =>
        url.startsWith("/api/consultant/earnings/schedule")
          ? { rows: [], livePayoutsEnabled: false }
          : response,
    };
  }) as unknown as typeof fetch;
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (global as { fetch?: unknown }).fetch;
});

it("renders the hold date on a PENDING row", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <EarningsSummaryPanel consultantId="c_1" view="activity" />
      </QueryClientProvider>,
    );
  });
  // Poll until the query resolves and the list renders; a fixed number of
  // microtask flushes was not enough when the suite ran under load.
  const findPending = () =>
    Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.startsWith("Pending"),
    );
  for (let i = 0; i < 100 && !findPending(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }

  const pending = findPending();
  expect(pending).toBeDefined();
  await act(async () => {
    pending!.click();
  });

  expect(container.textContent).toMatch(/available on \d{1,2} \w{3}/);
  expect(container.textContent).not.toMatch(/PENDING/);
});
