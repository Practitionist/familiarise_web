/**
 * The Stuck work "Refund to source" button for each step the queue derives: a first attempt and a stale
 * reservation's resend are offered, and a reservation still answering or a refund pending at the gateway is not.
 */
import { render, screen } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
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
