/** A reset link that cannot work says why and stays until the person moves on. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const nav = vi.hoisted(() => ({ query: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
const resetPassword = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({ authClient: { resetPassword } }));

import ResetPasswordPage from "@/app/auth/reset-password/page";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([
  ["", "This reset link no longer works"],
  ["error=INVALID_TOKEN", "This reset link no longer works"],
  ["token=old&error=TOKEN_EXPIRED", "This reset link has expired"],
])("waits on a bad link (%s)", (query, title) => {
  nav.query = query;
  render(<ResetPasswordPage />);

  act(() => {
    vi.advanceTimersByTime(60_000);
  });

  expect(nav.replace).not.toHaveBeenCalled();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(title);
  expect(screen.getByRole("link", { name: "Get a new link" })).toHaveAttribute(
    "href",
    "/auth/forgot-password",
  );
  expect(screen.queryByLabelText("New password")).toBeNull();
});

it("goes on to sign in with the page the person was on their way to", async () => {
  nav.query = "token=t&callbackUrl=%2Fcheckout%2Fp-1%3Fa%3Db";
  resetPassword.mockResolvedValue({ error: null });
  render(<ResetPasswordPage />);
  for (const label of ["New password", "Type it again"])
    fireEvent.change(screen.getByLabelText(label, { selector: "input" }), {
      target: { value: "a long enough passphrase" },
    });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save new password" }));
  });

  const signIn = "/auth/signin?callbackUrl=%2Fcheckout%2Fp-1%3Fa%3Db";
  expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
    "href",
    signIn,
  );
  act(() => {
    vi.advanceTimersByTime(3000);
  });
  expect(nav.replace).toHaveBeenCalledWith(signIn);
});
