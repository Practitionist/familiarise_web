/** Settings › Account's password form: show and hide, and a forgotten password. */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const reset = vi.hoisted(() => vi.fn(async () => ({ error: null })));
vi.mock("@/lib/auth-client", () => ({
  authClient: { requestPasswordReset: reset },
  useSession: () => ({ data: { user: { email: "asha@example.com" } } }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { PasswordSection } from "@/components/dashboard/account/SignInSecuritySection";

afterEach(cleanup);

it("shows and hides all three passwords together", () => {
  const { container } = render(<PasswordSection />);
  const types = () =>
    [...container.querySelectorAll("input")].map((input) => input.type);
  expect(types()).toEqual(["password", "password", "password"]);
  fireEvent.click(screen.getByRole("button", { name: "Show passwords" }));
  expect(types()).toEqual(["text", "text", "text"]);
});

it("emails a reset link to the signed-in address", async () => {
  render(<PasswordSection />);
  fireEvent.click(screen.getByRole("button", { name: "I don’t remember it" }));
  fireEvent.click(screen.getByRole("button", { name: "Email me the link" }));
  expect(
    await screen.findByText(/We sent a link to asha@example.com/),
  ).toBeVisible();
  expect(reset).toHaveBeenCalledWith(
    expect.objectContaining({
      email: "asha@example.com",
      redirectTo: "/auth/reset-password",
    }),
  );
});
