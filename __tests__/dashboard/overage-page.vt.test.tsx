/**
 * @vitest-environment jsdom
 */

/** The overage page: a failed read is never the all-clear, and a submitted payment hides Pay until the server decides. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

import OveragePage from "../../app/dashboard/overage/page";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
}));

let sessionUserId = vi.hoisted(() => "user_1");
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: sessionUserId } } }),
}));

const KEY = "familiarise.overageSubmittedPayments:user_1";
const OTHER_KEY = "familiarise.overageSubmittedPayments:user_2";
const ALL_CLEAR = "You have no outstanding overage charges.";

function charge(status: "PENDING" | "FAILED" = "PENDING", id = "ch_1") {
  return {
    id,
    amountPaise: 25000,
    currency: "INR",
    status,
    programName: "Leadership track",
    orgName: "Acme",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

function reply(status: number, body: unknown) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: () => null },
  });
}

type Route = (url: string) => ReturnType<typeof reply>;
let listRoute: Route;
let verifyRoute: Route;
const fetchMock = vi.fn((url: string) =>
  url.startsWith("/api/checkout/verify") ? verifyRoute(url) : listRoute(url),
);

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <OveragePage />
    </QueryClientProvider>,
  );
  return client;
}

function seedMarker(submittedAt: number, key = KEY) {
  localStorage.setItem(
    key,
    JSON.stringify([{ chargeId: "ch_1", orderId: "order_1", submittedAt }]),
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionUserId = "user_1";
  global.fetch = fetchMock as unknown as typeof fetch;
  verifyRoute = () =>
    reply(400, { error: "Payment not completed", status: "PENDING" });
});

afterEach(() => vi.useRealTimers());

describe("reading the list", () => {
  it("shows an error with Retry on a failed first read, and the all-clear only after a successful empty read", async () => {
    listRoute = () => reply(500, { error: "boom" });
    renderPage();

    expect(
      await screen.findByText("Couldn't load your charges"),
    ).toBeInTheDocument();
    expect(screen.queryByText(ALL_CLEAR)).toBeNull();

    listRoute = () => reply(200, { charges: [] });
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText(ALL_CLEAR)).toBeInTheDocument();
  });

  it("keeps the last list and notes the failure when a refetch fails", async () => {
    listRoute = () => reply(200, { charges: [charge()] });
    const client = renderPage();
    await screen.findByText("Leadership track");

    listRoute = () => reply(503, { error: "down" });
    await act(async () => {
      await client.refetchQueries({ queryKey: ["member-overages"] });
    });

    expect(
      await screen.findByText(
        /Couldn't refresh — showing the last loaded list/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Leadership track")).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load your charges")).toBeNull();
  });
});

describe("a submitted payment", () => {
  it("hides Pay, rechecks through verify with sync=true, and says no longer due when the charge leaves the list unpaid", async () => {
    seedMarker(Date.now() - 1000);
    listRoute = () => reply(200, { charges: [charge()] });
    renderPage();

    expect(
      await screen.findByText("Payment submitted — confirming"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    expect(
      screen.getByRole("link", { name: "Contact support" }),
    ).toHaveAttribute("href", "/dashboard/go/auto/support");

    listRoute = () => reply(200, { charges: [] });
    fireEvent.click(screen.getByRole("button", { name: /recheck/i }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/checkout/verify?payment_intent=order_1&sync=true",
      ),
    );
    // Verify never answered SUCCEEDED, e.g. a refund reversal removed the charge.
    expect(await screen.findByRole("status")).toHaveTextContent(
      "This charge is no longer due.",
    );
    expect(screen.getByRole("status")).not.toHaveTextContent(
      "Payment confirmed",
    );
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it("says payment confirmed only once verify answered SUCCEEDED and the charge left the list", async () => {
    seedMarker(Date.now() - 1000);
    listRoute = () => reply(200, { charges: [charge()] });
    renderPage();
    await screen.findByText("Payment submitted — confirming");

    verifyRoute = () => reply(200, { status: "SUCCEEDED" });
    listRoute = () => reply(200, { charges: [] });
    fireEvent.click(screen.getByRole("button", { name: /recheck/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Payment confirmed",
    );
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it("keeps a marker another tab stored when it clears its own", async () => {
    seedMarker(Date.now() - 1000);
    listRoute = () =>
      reply(200, { charges: [charge(), charge("PENDING", "ch_2")] });
    renderPage();
    await screen.findByText("Payment submitted — confirming");

    // Another tab records a checkout for ch_2 after this tab loaded its markers.
    const otherTab = {
      chargeId: "ch_2",
      orderId: "order_2",
      submittedAt: Date.now(),
    };
    localStorage.setItem(
      KEY,
      JSON.stringify([
        ...JSON.parse(localStorage.getItem(KEY) ?? "[]"),
        otherTab,
      ]),
    );

    listRoute = () => reply(200, { charges: [charge("PENDING", "ch_2")] });
    fireEvent.click(screen.getByRole("button", { name: /recheck/i }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "This charge is no longer due.",
    );
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual([otherTab]),
    );
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
  });

  it("ignores and keeps another account's markers on a shared browser", async () => {
    seedMarker(Date.now() - 1000, OTHER_KEY);
    const theirs = localStorage.getItem(OTHER_KEY);
    listRoute = () => reply(200, { charges: [] });
    renderPage();

    expect(await screen.findByText(ALL_CLEAR)).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(localStorage.getItem(OTHER_KEY)).toBe(theirs);
  });

  it("keeps Pay hidden when verify answers SUCCEEDED but the charge is still listed", async () => {
    seedMarker(Date.now() - 1000);
    listRoute = () => reply(200, { charges: [charge()] });
    verifyRoute = () => reply(200, { status: "SUCCEEDED" });
    renderPage();

    await screen.findByText("Payment submitted — confirming");
    fireEvent.click(screen.getByRole("button", { name: /recheck/i }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /recheck/i })).toBeEnabled(),
    );
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });

  it("brings Pay back when the server lists the charge FAILED", async () => {
    seedMarker(Date.now() - 1000);
    listRoute = () => reply(200, { charges: [charge("FAILED")] });
    renderPage();

    expect(
      await screen.findByRole("button", { name: "Pay" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("didn't go through");
    await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
  });

  it("turns to still-confirming after the auto-recheck and adds the refund copy at 15 minutes, never offering Pay", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T10:00:00.000Z") });
    seedMarker(Date.now());
    listRoute = () => reply(200, { charges: [charge()] });
    renderPage();

    expect(
      await screen.findByText("Payment submitted — confirming"),
    ).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    });
    expect(screen.getByText("Still confirming…")).toBeInTheDocument();
    expect(screen.queryByText(/refunded automatically/)).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([u]) =>
        u.startsWith("/api/checkout/verify"),
      ),
    ).toHaveLength(8);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12 * 60 * 1000);
    });
    expect(
      screen.getByText(
        /refunded automatically by Razorpay within 5 working days/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Pay" })).toBeNull();
    expect(localStorage.getItem(KEY)).not.toBeNull();
  });
});
