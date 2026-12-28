/**
 * The two-factor challenge page: an already-finished challenge (another tab)
 * redirects instead of showing "expired", and an ended challenge offers
 * "Sign in again" with the same callback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const replace = vi.hoisted(() => vi.fn());
// Stable identity: the page's session-check effect lists `router` in its deps.
const router = vi.hoisted(() => ({ replace }));
const searchParams = vi.hoisted(
  () => new URLSearchParams("callbackUrl=/dashboard/ops"),
);
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => searchParams,
}));
vi.mock("next/link", () => ({
  __esModule: true,
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

const getSession = vi.hoisted(() => vi.fn());
const verifyTotp = vi.hoisted(() => vi.fn());
const verifyBackupCode = vi.hoisted(() => vi.fn());
const authFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-client", () => ({
  authClient: {
    $fetch: (...args: unknown[]) => authFetch(...args),
    getSession: (...args: unknown[]) => getSession(...args),
    twoFactor: {
      verifyTotp: (...args: unknown[]) => verifyTotp(...args),
      verifyBackupCode: (...args: unknown[]) => verifyBackupCode(...args),
    },
  },
}));

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import TwoFactorChallengePage from "../../app/auth/two-factor/page";

let container: HTMLDivElement;
let root: Root;

const signedOut = { data: null, error: null };
const signedIn = { data: { user: { id: "u1" } }, error: null };

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  const form = container.querySelector("form");
  await act(async () => {
    form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  });
  await flush();
}

function codeInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>("#two-factor-code");
  if (!input) throw new Error("code input not rendered");
  return input;
}

async function render() {
  await act(async () => {
    root.render(<TwoFactorChallengePage />);
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("TwoFactorChallengePage", () => {
  it("redirects on mount when the browser is already signed in", async () => {
    getSession.mockResolvedValue(signedIn);
    await render();
    expect(replace).toHaveBeenCalledWith("/dashboard/ops");
  });

  it("offers 'Sign in again' with the same callback once the challenge has ended", async () => {
    getSession.mockResolvedValue(signedOut);
    verifyTotp.mockResolvedValue({
      data: null,
      error: { code: "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE", status: 400 },
    });
    await render();
    typeInto(codeInput(), "123456");
    await submit();

    expect(replace).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Too many wrong codes");
    const again = Array.from(container.querySelectorAll("a")).find(
      (a) => a.textContent === "Sign in again",
    );
    expect(again?.getAttribute("href")).toBe(
      "/auth/signin?callbackUrl=%2Fdashboard%2Fops",
    );
    expect(codeInput().disabled).toBe(true);
    expect(codeInput().getAttribute("aria-describedby")).toBe(
      "two-factor-error",
    );
  });

  it("redirects instead of showing 'expired' when another tab finished the challenge", async () => {
    getSession.mockResolvedValueOnce(signedOut).mockResolvedValueOnce(signedIn);
    verifyTotp.mockResolvedValue({
      data: null,
      error: { code: "INVALID_TWO_FACTOR_COOKIE", status: 401 },
    });
    await render();
    typeInto(codeInput(), "123456");
    await submit();

    expect(replace).toHaveBeenCalledWith("/dashboard/ops");
    expect(container.textContent).not.toContain("Your verification expired");
  });

  it("sends an unreadable setup to an administrator and keeps the other ways in", async () => {
    getSession.mockResolvedValue(signedOut);
    verifyTotp.mockResolvedValue({
      data: null,
      error: { code: "TWO_FACTOR_SECRET_UNREADABLE", status: 422 },
    });
    await render();
    typeInto(codeInput(), "123456");
    await submit();

    expect(container.textContent).toContain(
      "Your two-factor setup can't be read. Ask an administrator to reset it from the Team page. If you are an administrator, sign in again and choose 'Can't use your authenticator or backup codes?'.",
    );
    expect(container.textContent).toContain("Use a backup code");
    expect(codeInput().disabled).toBe(false);
  });

  async function askForRecoveryLink() {
    const click = (label: string) => {
      const button = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.includes(label),
      );
      if (!button) throw new Error(`no button: ${label}`);
      act(() => button.click());
    };
    click("Can't use your authenticator or backup codes?");
    expect(container.textContent).toContain(
      "Staff: ask an administrator to reset your two-factor.",
    );
    click("Email me a recovery link");
    await flush();
  }

  it("offers an emailed recovery link and shows one answer whatever the account", async () => {
    getSession.mockResolvedValue(signedOut);
    authFetch.mockResolvedValue({ data: { status: true }, error: null });
    await render();
    await askForRecoveryLink();

    expect(authFetch).toHaveBeenCalledWith("/two-factor-recovery/request", {
      method: "POST",
    });
    expect(container.textContent).toContain(
      "If this account can use email recovery, a link is on its way. It works once, for 15 minutes.",
    );
  });

  it("says so honestly when email is stopped, and that no link was sent", async () => {
    getSession.mockResolvedValue(signedOut);
    authFetch.mockResolvedValue({
      data: null,
      error: {
        status: 503,
        code: "EMAIL_SENDING_STOPPED",
        sendingStop: {
          reason: "MONTHLY_QUOTA",
          until: "2026-12-31T00:00:00.000Z",
        },
      },
    });
    await render();
    await askForRecoveryLink();

    expect(container.textContent).toContain(
      "We can't send email right now. Please try again later.",
    );
    expect(container.textContent).not.toContain("a link is on its way");
  });

  it("submits backup codes trimmed, with autofill off", async () => {
    getSession.mockResolvedValue(signedOut);
    verifyBackupCode.mockResolvedValue({
      data: null,
      error: { code: "INVALID_BACKUP_CODE", status: 401 },
    });
    await render();
    const toggle = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Use a backup code"),
    );
    act(() => toggle?.click());
    expect(codeInput().getAttribute("autocomplete")).toBe("off");

    typeInto(codeInput(), "  abcde-fghjk ");
    await submit();

    expect(verifyBackupCode).toHaveBeenCalledWith(
      expect.objectContaining({ code: "abcde-fghjk" }),
    );
  });
});
