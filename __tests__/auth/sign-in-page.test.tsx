/**
 * The sign-in form keeps a refusal's reason on the page, and offers the
 * company's own sign-in by itself once the email's domain has one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const nav = vi.hoisted(() => ({ query: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(nav.query),
}));
const signInEmail = vi.hoisted(() => vi.fn());
const signInPasskey = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false, refetch: vi.fn() }),
  signIn: {
    email: (...a: unknown[]) => signInEmail(...a),
    passkey: (...a: unknown[]) => signInPasskey(...a),
  },
}));
vi.mock("@/app/auth/useSignedInRedirect", () => ({
  useSignedInRedirect: () => undefined,
}));

import { SignInForm } from "@/app/auth/signin/SignInForm";
import { AUTH_ERROR_COPY } from "@/lib/labels/auth-errors";

const domainCheck = vi.fn();
// jsdom has no scrollIntoView.
const scrolledIntoView = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  nav.query = "";
  window.HTMLElement.prototype.scrollIntoView = scrolledIntoView;
  domainCheck.mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", domainCheck);
});
afterEach(() => vi.unstubAllGlobals());

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label, { selector: "input" }), {
    target: { value },
  });

async function submit() {
  type("Email", "ada@example.com");
  type("Password", "not-the-password");
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("a refused sign-in", () => {
  it("says why under the password field until it is retyped", async () => {
    signInEmail.mockResolvedValue({
      data: null,
      error: { code: "INVALID_EMAIL_OR_PASSWORD", status: 401 },
    });
    render(<SignInForm />);
    await submit();

    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent(
      AUTH_ERROR_COPY.INVALID_EMAIL_OR_PASSWORD.title,
    );
    expect(
      screen.getByLabelText("Password", { selector: "input" }),
    ).toHaveAccessibleDescription(reason.textContent ?? "");

    type("Password", "another");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a reason that belongs to no field in a box, with its next step", async () => {
    signInEmail.mockResolvedValue({
      data: null,
      error: { code: "BANNED_USER", status: 403 },
    });
    render(<SignInForm />);
    await submit();

    const reason = await screen.findByRole("alert");
    expect(reason).toHaveTextContent(AUTH_ERROR_COPY.BANNED_USER.title);
    expect(scrolledIntoView).toHaveBeenCalledTimes(1);
    expect(scrolledIntoView.mock.contexts[0]).toBe(reason);
    expect(
      screen.getByRole("link", { name: "Contact support" }),
    ).toBeInTheDocument();
  });
});

describe("the company sign-in button", () => {
  const answer = (enforceSSO: boolean) =>
    domainCheck.mockResolvedValue({
      ok: true,
      json: async () => ({
        enforceSSO,
        organizationName: "Sample Company",
        ssoBody: { providerId: "p", domain: "sample.test" },
      }),
    });

  it.each([
    ["beside the password", false],
    ["in place of the password", true],
  ])("appears %s once the email is left", async (_name, enforced) => {
    answer(enforced);
    render(<SignInForm />);
    expect(screen.queryByRole("button", { name: /Sample Company/ })).toBeNull();

    type("Email", "ada@sample.test");
    fireEvent.blur(screen.getByLabelText("Email"));

    expect(
      await screen.findByRole("button", {
        name: "Sign in with Sample Company",
      }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.queryByLabelText("Password", { selector: "input" }) === null,
      ).toBe(enforced),
    );
    expect(screen.queryByText("Work or staff sign-in") === null).toBe(enforced);
  });
});

it("takes the page they were on their way to along to the password reset", () => {
  nav.query = "callbackUrl=%2Fcheckout%2Fp-1";
  render(<SignInForm />);
  expect(
    screen.getByRole("link", { name: /forgot password/i }),
  ).toHaveAttribute(
    "href",
    "/auth/forgot-password?callbackUrl=%2Fcheckout%2Fp-1",
  );
});
