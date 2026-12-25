/** A reset link that cannot work says why and stays until the person moves on. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

const nav = vi.hoisted(() => ({ query: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: {} }));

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
