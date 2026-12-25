/**
 * The refund dialog's confirm stays disabled while its request is in flight, so a
 * double-click sends one refund request, not two.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (...a: unknown[]) => mockFetchWithReauth(...a),
}));

import { RefundDoorDialog } from "@/components/dashboard/backoffice/money/RefundDoorDialog";

// The real dialog picks its desktop shape from a media query, and its checkbox measures itself; jsdom has neither.
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
});

it("disables the refund button while the request is pending, so a second click sends nothing", async () => {
  // The refund request never answers within the test.
  mockFetchWithReauth.mockReturnValue(new Promise(() => undefined));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundDoorDialog
        door="issue"
        presetPaymentId="pay_1"
        presetAmountRupees="100"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );

  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "learner asked for a refund" },
  });
  const confirm = screen.getByRole("button", { name: "Refund" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);

  await waitFor(() => expect(confirm).toBeDisabled());
  fireEvent.click(confirm);
  expect(mockFetchWithReauth).toHaveBeenCalledTimes(1);
  expect(mockFetchWithReauth.mock.calls[0][0]).toBe("/api/admin/refunds/issue");
});

it("asks for REFUND on ₹10,000 or more, says a refund cannot be undone, and sends the word", async () => {
  mockFetchWithReauth.mockReset().mockReturnValue(new Promise(() => undefined));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundDoorDialog
        door="issue"
        presetPaymentId="pay_1"
        presetAmountRupees="15000"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("note").textContent).toMatch(
    /A refund cannot be undone/,
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "learner asked for a refund" },
  });
  const confirm = screen.getByRole("button", { name: "Refund" });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(confirm);
  await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
  const init = mockFetchWithReauth.mock.calls[0][1] as { body: string };
  expect(JSON.parse(init.body)).toMatchObject({
    paymentId: "pay_1",
    amountPaise: 1_500_000,
    confirm: "REFUND",
  });
});

it("forgets the typed REFUND when the payment or amount changes, and sends only a word typed for what is sent", async () => {
  mockFetchWithReauth.mockReset().mockReturnValue(new Promise(() => undefined));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundDoorDialog door="issue" onClose={vi.fn()} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Payment id"), {
    target: { value: "pay_A" },
  });
  fireEvent.change(screen.getByLabelText("Amount in rupees"), {
    target: { value: "15000" },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "learner asked for a refund" },
  });
  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  const confirm = screen.getByRole("button", { name: "Refund" });
  expect(confirm).toBeEnabled();

  fireEvent.change(screen.getByLabelText("Payment id"), {
    target: { value: "pay_B" },
  });
  fireEvent.change(screen.getByLabelText("Amount in rupees"), {
    target: { value: "20000" },
  });
  expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
  expect(confirm).toBeDisabled();

  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(confirm);
  await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
  const init = mockFetchWithReauth.mock.calls[0][1] as { body: string };
  expect(JSON.parse(init.body)).toMatchObject({
    paymentId: "pay_B",
    amountPaise: 2_000_000,
    confirm: "REFUND",
  });
});

it("forgets the typed REFUND when a ladder override's percentage changes, though the refundable ceiling stays the same", async () => {
  mockFetchWithReauth.mockReset().mockReturnValue(new Promise(() => undefined));
  const PAY = "0199a1b2-0000-7000-8000-0000000000aa";
  const originalFetch = global.fetch;
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      json: async () => ({
        amountPaise: 3_000_000,
        currency: "INR",
        refunds: [],
        disputes: [],
      }),
    };
  }) as unknown as typeof fetch;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundDoorDialog
        door="override"
        presetPaymentId={PAY}
        presetAmountRupees="40"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  const word = await screen.findByLabelText(/to confirm/);
  fireEvent.change(word, { target: { value: "REFUND" } });
  fireEvent.change(screen.getByLabelText("Refund percentage (0–100)"), {
    target: { value: "100" },
  });
  expect(screen.getByLabelText(/to confirm/)).toHaveValue("");
  global.fetch = originalFetch;
});

describe("an amount refunded on a plan says what it is for", () => {
  const PLAN_PAYMENT = "0192f0c1-0000-7000-8000-0000000000aa";
  /** The dialog on a ₹6,000 payment of a booking of `type`, its reason and amount filled in. */
  async function openOn(type: "MENTORSHIP" | "CLASS", props: object = {}) {
    mockFetchWithReauth
      .mockReset()
      .mockReturnValue(new Promise(() => undefined));
    globalThis.fetch = vi.fn(async function () {
      return {
        ok: true,
        json: async () => ({
          id: PLAN_PAYMENT,
          amountPaise: 600_000,
          currency: "INR",
          refunds: [],
          disputes: [],
          appointment: { id: "a-1", appointmentType: type },
        }),
      };
    }) as unknown as typeof fetch;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RefundDoorDialog
          door="issue"
          presetPaymentId={PLAN_PAYMENT}
          presetAmountRupees="500"
          onClose={vi.fn()}
          {...props}
        />
      </QueryClientProvider>,
    );
    await screen.findByText(/Still refundable/);
    fireEvent.change(screen.getByLabelText("Reason"), {
      target: { value: "sorry for the delay" },
    });
  }
  const send = (name: string | RegExp = "Refund") =>
    fireEvent.click(screen.getByRole("button", { name }));
  const sent = () =>
    JSON.parse(
      (mockFetchWithReauth.mock.calls[0][1] as { body: string }).body,
    ) as Record<string, unknown>;

  it("chooses nothing for the operator, sends nothing until they choose, then sends the choice", async () => {
    await openOn("MENTORSHIP");
    for (const option of screen.getAllByRole("radio"))
      expect(option).not.toBeChecked();
    send();
    expect(
      await screen.findByText("Say what this refund is for."),
    ).toBeInTheDocument();
    expect(mockFetchWithReauth).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Goodwill, on top"));
    send();

    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    expect(sent()).toMatchObject({ amountPaise: 50_000, purpose: "GOODWILL" });
  });

  it.each([
    ["a class seat", "CLASS" as const, {}],
    [
      "a held top-up's row",
      "MENTORSHIP" as const,
      { presetTopUpRef: `owed-already-held:${PLAN_PAYMENT}:k` },
    ],
  ])("asks nothing for %s, and sends no choice", async (_case, type, props) => {
    await openOn(type, props);
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    send();
    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    expect(sent()).not.toHaveProperty("purpose");
  });

  it("names the held top-up on its amount, and none on a full refund, which returns more than it", async () => {
    const presetTopUpRef = `owed-already-held:${PLAN_PAYMENT}:k`;
    await openOn("CLASS", { presetTopUpRef });
    fireEvent.click(screen.getByLabelText(/^Full refund of/));
    send(/^Full refund of/);
    await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalledTimes(1));
    expect(sent()).not.toHaveProperty("paysTopUp");
  });
});

/** The dialog opened from a held top-up's ₹1,000 row, its reason filled in. */
function openOnTopUp() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundDoorDialog
        door="issue"
        presetPaymentId="pay_1"
        presetAmountRupees="1000"
        presetTopUpRef="owed-already-held:pay_1:occ:s4:pay:pay_1"
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "the held session's top-up" },
  });
}

it("shows the refusal of a top-up another operator already paid", async () => {
  const error =
    "What this top-up still owes has changed. Open the refund again.";
  mockFetchWithReauth.mockReset().mockResolvedValue(
    new Response(JSON.stringify({ error, code: "REFUND_QUOTE_CHANGED" }), {
      status: 409,
    }),
  );
  openOnTopUp();
  fireEvent.click(screen.getByRole("button", { name: "Refund" }));
  expect(await screen.findByText(error)).toBeInTheDocument();
});
