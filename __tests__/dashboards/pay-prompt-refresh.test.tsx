/**
 * The pay prompts outside the booking page catch up with a capture made
 * elsewhere: the learner's pending-payments read refetches on every return and
 * polls while a payment is due; the staff awaiting-payment list refetches on
 * return while a live link is listed and never polls.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  QueryClientProvider,
  focusManager,
  useQuery,
} from "@tanstack/react-query";

import { makeQueryClient } from "@/providers/ReactQueryProvider";
import { AWAITING_PAYMENT_POLL_MS } from "@/lib/dashboard/pay-prompt-refresh";
import { pendingPaymentsQuery } from "@/app/dashboard/consultee/[consulteeId]/(features)/home/PendingPaymentsWidget";
import { NeedsYouBand } from "@/app/dashboard/consultee/[consulteeId]/(features)/payments/NeedsYouBand";
import { approvalPaymentsQuery } from "@/components/dashboard/shared/AwaitingPaymentPanel";

const pendingRow = {
  id: "cons-1",
  type: "consultation",
  title: "Career chat",
  consultantName: "Asha Rao",
  amountPaise: 150_000,
  currency: "INR",
  paymentUrl: "https://rzp.io/l/abc",
  approvedAt: "2026-09-19T09:00:00Z",
  expiresAt: "2099-01-01T00:00:00Z",
  isExpiringSoon: false,
  source: "approval_pending",
  appointmentId: "appt-1",
};
const pendingPayload = (rows: unknown[]) => ({
  pendingPayments: rows,
  lapsedPayLinks: [],
  failedRefunds: [],
});

const approvalRow = (isExpired: boolean) => ({
  id: "req-1",
  appointmentId: "appt-1",
  type: "consultation",
  title: "Career chat",
  consultantName: "Asha Rao",
  consulteeName: "Charlotte",
  consulteeEmail: "c@x.test",
  amountPaise: 150_000,
  currency: "INR",
  paymentUrl: "/pay/pay-1",
  approvedAt: "2026-09-19T09:00:00Z",
  expiresAt: "2099-01-01T00:00:00Z",
  isExpired,
  isExpiringSoon: false,
});

let container: HTMLDivElement;
let root: Root;
const fetchMock = jest.fn();

function PendingProbe() {
  useQuery(pendingPaymentsQuery("c-1"));
  return null;
}

function ApprovalProbe() {
  useQuery(approvalPaymentsQuery);
  return null;
}

/** Mount with the server-seeded read, as the page's HydrationBoundary does. */
async function mountWith(
  key: readonly unknown[],
  seed: unknown,
  node: React.ReactElement,
) {
  const client = makeQueryClient();
  client.setQueryData(key, seed);
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    );
  });
  return client;
}

/** Settle the fetch and the library's setTimeout(0) notify batch. */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await jest.advanceTimersByTimeAsync(0);
  });
}

/** The viewer leaves the tab and comes back. */
async function returnToTab() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
  await flush();
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

const answer = (body: unknown) =>
  fetchMock.mockResolvedValue({ ok: true, json: async () => body });

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  focusManager.setFocused(undefined);
  delete (global as { fetch?: unknown }).fetch;
  jest.useRealTimers();
});

describe("the learner's pending payments", () => {
  const key = ["pending-payments", "c-1"] as const;

  it("a due payment, returned to inside the fresh window, refetches once and stops polling once paid", async () => {
    answer(pendingPayload([]));
    await mountWith(key, pendingPayload([pendingRow]), <PendingProbe />);
    await advance(5_000);
    await returnToTab();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dashboard/consultee/c-1/pending-payments",
    );

    await advance(AWAITING_PAYMENT_POLL_MS * 4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a due payment catches up without the learner leaving the tab", async () => {
    answer(pendingPayload([]));
    await mountWith(key, pendingPayload([pendingRow]), <PendingProbe />);
    await advance(AWAITING_PAYMENT_POLL_MS + 1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("nothing due neither refetches inside the fresh window nor polls", async () => {
    answer(pendingPayload([]));
    await mountWith(key, pendingPayload([]), <PendingProbe />);
    await advance(5_000);
    await returnToTab();
    await advance(AWAITING_PAYMENT_POLL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the Payments tab polls once per interval, though the band and the widget both read it", async () => {
    answer(pendingPayload([pendingRow]));
    const client = await mountWith(
      key,
      pendingPayload([pendingRow]),
      <NeedsYouBand consulteeId="c-1" />,
    );
    // One interval timer runs per observer, so only one of the two may poll.
    const query = client.getQueryCache().find({ queryKey: key })!;
    const polling = query.observers.filter((observer) => {
      const interval = observer.options.refetchInterval;
      return typeof interval === "function" ? interval(query) : interval;
    });
    expect(query.observers).toHaveLength(2);
    expect(polling).toHaveLength(1);

    await advance(AWAITING_PAYMENT_POLL_MS + 1_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await advance(AWAITING_PAYMENT_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("the staff awaiting-payment list", () => {
  const key = ["approval-payments"] as const;

  it("refetches on return when a live link is listed, and never polls", async () => {
    answer({ approvalPayments: [approvalRow(false)] });
    await mountWith(
      key,
      { approvalPayments: [approvalRow(false)] },
      <ApprovalProbe />,
    );
    await advance(5_000);
    await returnToTab();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/dashboard/admin/approval-payments",
    );

    await advance(AWAITING_PAYMENT_POLL_MS * 4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lists only lapsed links: no refetch inside the fresh window", async () => {
    answer({ approvalPayments: [approvalRow(true)] });
    await mountWith(
      key,
      { approvalPayments: [approvalRow(true)] },
      <ApprovalProbe />,
    );
    await advance(5_000);
    await returnToTab();
    await advance(AWAITING_PAYMENT_POLL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
