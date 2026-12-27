/**
 * Sign-in and sign-up in the middle of a booking: both pages show the picked
 * time in the visitor's zone with a way back to change it, carry it between
 * them, never say it is held, and ignore a `returnTo` that leaves the site.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const state = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.query),
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false, refetch: vi.fn() }),
  signIn: {},
  signUp: {},
}));
vi.mock("@/app/auth/useSignedInRedirect", () => ({
  useSignedInRedirect: () => undefined,
}));
vi.mock("@/hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: "Asia/Kolkata", isLoading: false }),
}));

import { SignInForm } from "@/app/auth/signin/SignInForm";
import { SignUpForm } from "@/app/auth/signup/SignUpForm";
import { bookTimeHref } from "@/lib/booking/picked-time";
import { authHref, pickedTimeReturn } from "@/lib/navigation/auth-return";

const PICK = {
  startsAt: "2026-11-04T10:00:00.000Z",
  endsAt: "2026-11-04T11:00:00.000Z",
};
const BACK = bookTimeHref("cp-1", "plan-1", PICK);
const CHECKOUT = "/checkout/plans/consultation/plan-1?startsAt=x";

const visit = (returnTo: string | null) => {
  state.query = new URL(
    authHref("signin", CHECKOUT, returnTo),
    "https://x.test",
  ).search;
};
beforeEach(() => visit(BACK));

describe.each([
  ["sign-in", SignInForm, "Create a free account", "/auth/signup"],
  ["sign-up", SignUpForm, "Sign in", "/auth/signin"],
] as const)("the %s page", (_name, Form, other, otherPath) => {
  it("shows the picked time in the visitor's zone, says it is not held, and links back to it", () => {
    render(<Form />);
    expect(
      screen.getByText(/Wed, 4 Nov, 3:30 – 4:30 PM IST/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/isn't held while you sign in/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/selection is saved/)).toBeNull();
    expect(
      screen.getByRole("link", { name: "Change time" }).getAttribute("href"),
    ).toBe(BACK);
  });

  it("carries the checkout and the picked time to the other page", () => {
    render(<Form />);
    const href = new URL(
      screen.getByRole("link", { name: other }).getAttribute("href") ?? "",
      "https://x.test",
    );
    expect(href.pathname).toBe(otherPath);
    expect(href.searchParams.get("callbackUrl")).toBe(CHECKOUT);
    expect(href.searchParams.get("returnTo")).toBe(BACK);
  });

  it("shows nothing for a way back that leaves the site", () => {
    visit(`https://evil.example${BACK}`);
    render(<Form />);
    expect(screen.queryByRole("link", { name: "Change time" })).toBeNull();
  });
});

it.each([
  [`//evil.example${BACK}`],
  [`/\\evil.example${BACK}`],
  ["/dashboard?action=book&startsAt=2026-11-04T10:00:00.000Z"],
  ["/explore/experts/cp-1?action=book&plan=p&startsAt=soon&endsAt=later"],
  [null],
])("reads no picked time from %s", (returnTo) => {
  expect(pickedTimeReturn(returnTo)).toBeNull();
});
