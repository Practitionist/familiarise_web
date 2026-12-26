/**
 * The Stuck work "Refund to source" button for each step the queue derives: a first attempt and a stale
 * reservation's resend are offered, and a reservation still answering or a refund pending at the gateway is not.
 * A refusal's toast follows the route's code: a refund already pending or an unanswered request is not a failure.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
const mockFetchWithReauth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (...a: unknown[]) => mockFetchWithReauth(...a),
}));

import { ParkedCaptureRefundButton } from "@/components/dashboard/backoffice/ParkedCaptureRefundButton";

const action = (step: "first_attempt" | "resend_attempt" | "waiting") => ({
  kind: "parkedCaptureRefund" as const,
  gatewayPaymentId: "pay_Button00000001",
  heldText: "₹500.00",
  step,
});

it.each([
  ["first_attempt", "Refund to source", true],
  ["resend_attempt", "Send refund again", true],
  ["waiting", "Refund to source", false],
] as const)("a %s row shows %s, enabled: %s", (step, label, enabled) => {
  render(<ParkedCaptureRefundButton action={action(step)} />);

  const button = screen.getByRole("button", { name: label });
  expect((button as HTMLButtonElement).disabled).toBe(!enabled);
});

const IN_PROGRESS =
  "A refund of this capture is pending at the gateway. Wait for it to be processed or to fail.";
const UNANSWERED =
  "The gateway did not answer (Razorpay refund failed with HTTP 504). The refund stays pending until its record arrives; if none does, try again in a few minutes.";
const REFUSED =
  "The gateway refused the refund: The amount is more than the refundable amount";

it.each([
  [
    "REFUND_IN_PROGRESS",
    409,
    IN_PROGRESS,
    { title: "Refund pending at the gateway", description: IN_PROGRESS },
  ],
  [
    "GATEWAY_UNANSWERED",
    502,
    UNANSWERED,
    { title: "No answer from the gateway yet", description: UNANSWERED },
  ],
  [
    "GATEWAY_REFUSED",
    502,
    REFUSED,
    {
      title: "The refund didn't go through",
      description: REFUSED,
      variant: "destructive",
    },
  ],
])(
  "a resend the route refuses with %s gets a toast that says so",
  async (code, status, error, toast) => {
    // The route's refusal body, as `refusalResponse` answers an `OpsRefusal`.
    mockFetchWithReauth.mockResolvedValueOnce({
      ok: false,
      status,
      json: async () => ({ error, code }),
    });
    render(<ParkedCaptureRefundButton action={action("resend_attempt")} />);

    fireEvent.click(screen.getByRole("button", { name: "Send refund again" }));
    fireEvent.change(
      screen.getByLabelText("Reason (kept in the activity log)"),
      {
        target: { value: "the first request timed out" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Send ₹500.00 again" }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(toast);
  },
);

it("asks for the row's typed word, says a refund cannot be undone, and sends the word", async () => {
  mockFetchWithReauth.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => ({ result: {} }),
  });
  render(
    <ParkedCaptureRefundButton
      action={{ ...action("first_attempt"), confirmWord: "REFUND" }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Refund to source" }));
  expect(screen.getByRole("note").textContent).toMatch(
    /A refund cannot be undone/,
  );
  fireEvent.change(screen.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "no booking behind this capture" },
  });
  const confirm = screen.getByRole("button", { name: "Refund ₹500.00" });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(confirm);
  await waitFor(() => expect(mockFetchWithReauth).toHaveBeenCalled());
  const init = mockFetchWithReauth.mock.calls.at(-1)?.[1] as { body: string };
  expect(JSON.parse(init.body)).toEqual({
    gatewayPaymentId: "pay_Button00000001",
    reason: "no booking behind this capture",
    confirm: "REFUND",
  });
});
