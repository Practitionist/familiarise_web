/** The page a visitor was on their way to survives the password reset. */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

const nav = vi.hoisted(() => ({ query: "" }));
const requestPasswordReset = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
  authClient: { requestPasswordReset },
}));

import ForgotPasswordPage from "@/app/auth/forgot-password/page";
import { resetReturnPath } from "@/lib/navigation/auth-return";

beforeEach(() => {
  requestPasswordReset.mockReset().mockResolvedValue({ error: null });
});

it.each([
  [
    "callbackUrl=%2Fcheckout%2Fp-1",
    "/auth/reset-password?callbackUrl=%2Fcheckout%2Fp-1",
    "/auth/signin?callbackUrl=%2Fcheckout%2Fp-1",
  ],
  ["", "/auth/reset-password", "/auth/signin"],
  [
    "callbackUrl=https%3A%2F%2Felsewhere.example",
    "/auth/reset-password",
    "/auth/signin",
  ],
])(
  "asks for a link that comes back (%s)",
  async (query, redirectTo, signIn) => {
    nav.query = query;
    render(<ForgotPasswordPage />);
    expect(screen.getByRole("link", { name: "Sign in" })).toHaveAttribute(
      "href",
      signIn,
    );
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "ada@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send the link" }));

    await screen.findByText("Check your email");
    expect(requestPasswordReset).toHaveBeenCalledWith(
      expect.objectContaining({ redirectTo }),
    );
  },
);

const resetUrl = (redirectTo: string) =>
  `https://app.test/api/auth/reset-password/t?callbackURL=${encodeURIComponent(redirectTo)}`;

it.each([
  [
    resetUrl("/auth/reset-password?callbackUrl=%2Fcheckout%2Fp-1"),
    "/checkout/p-1",
  ],
  [resetUrl("/auth/reset-password"), null],
  [resetUrl("/auth/reset-password?callbackUrl=%2F%2Felsewhere.example"), null],
  [resetUrl("https://elsewhere.example/?callbackUrl=%2Fcheckout"), null],
  ["https://app.test/api/auth/reset-password/t", null],
  ["", null],
])("reads a same-site path from the reset URL (%s)", (url, path) => {
  expect(resetReturnPath(url)).toBe(path);
});
