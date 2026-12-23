/**
 * The "When you get paid" section dates its lines from the response it shows:
 * a read that failed before Monday's 20:00 UTC batch and succeeded on a retry
 * two days later names the next Tuesday, not the one that has passed.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { EarningsSchedule } from "../../app/dashboard/consultant/[consultantId]/(features)/earnings/EarningsSchedule";
import type { EarningsScheduleRead } from "../../lib/dashboard/earnings-schedule";

const read: EarningsScheduleRead = {
  livePayoutsEnabled: true,
  rows: [
    {
      planType: "consultation",
      planId: "plan_1",
      title: "Career coaching",
      appointmentId: "appt_1",
      startedOn: "2027-01-11T12:30:00.000Z",
      ordinal: null,
      status: "READY",
      holdUntilAt: "2027-01-13T13:30:00.000Z",
      wasPaid: false,
      payoutStatus: null,
      payoutSubmitted: false,
      payoutGatewayStatus: null,
      disputeHold: false,
      refundTiming: null,
      refundedBeforePayoutPaise: null,
      takenBackAfterPayoutPaise: null,
      moneyOwed: false,
      sharePaise: 300_000,
      refundedPaise: 0,
      paidAt: null,
      earnings: [{ order: 1, netPaise: 300_000 }],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Mon 18 Jan 2027, one minute before the batch window. Only Date is faked.
  vi.useFakeTimers({
    now: new Date("2027-01-18T19:59:00.000Z"),
    toNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (global as { fetch?: unknown }).fetch;
  vi.useRealTimers();
});

async function until(found: () => boolean) {
  for (let i = 0; i < 100 && !found(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

it("dates a retried read from the response, not from the failed first request", async () => {
  global.fetch = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
    .mockResolvedValue({
      ok: true,
      json: async () => read,
    }) as unknown as typeof fetch;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <EarningsSchedule
          consultantId="c_1"
          isOwnDashboard
          batchPayoutsCreatedAt={[]}
          payoutBlocked={false}
          payoutsPaused={false}
          perPayoutCapPaise={null}
        />
      </QueryClientProvider>,
    );
  });
  const retry = () =>
    Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "Try again",
    );
  await until(() => retry() !== undefined);

  // Wed 20 Jan: the Tue 19 Jan batch has passed.
  vi.setSystemTime(new Date("2027-01-20T10:00:00.000Z"));
  await act(async () => {
    retry()!.click();
  });
  await until(
    () => container.textContent?.includes("Career coaching") ?? false,
  );

  expect(container.textContent).toContain(
    "Goes into the weekly payout on Tue 26 Jan, or use Get paid now.",
  );
});
