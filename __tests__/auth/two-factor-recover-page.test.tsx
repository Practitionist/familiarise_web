/** The page an emailed recovery link opens: only its button may change anything, because mail scanners open links. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let searchParams = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({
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
const authFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-client", () => ({
  authClient: { $fetch: (...args: unknown[]) => authFetch(...args) },
}));

import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import RecoverPage, { metadata } from "../../app/auth/two-factor/recover/page";
import { recoveryConfirmBodySchema } from "../../lib/auth/two-factor-recovery-contract";

let container: HTMLDivElement;
let root: Root;

async function open(query: string) {
  searchParams = new URLSearchParams(query);
  window.history.replaceState(null, "", `/auth/two-factor/recover?${query}`);
  await act(async () => {
    root.render(<RecoverPage />);
  });
}

async function press(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(label),
  );
  if (!button) throw new Error(`no button: ${label}`);
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no scrollIntoView.
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the recovery link page", () => {
  it("sends no referrer and is not indexed", () => {
    expect(metadata).toMatchObject({
      referrer: "no-referrer",
      robots: { index: false, follow: false },
    });
  });

  it("changes nothing on open; the button sends the token the endpoint accepts and drops it from the address", async () => {
    authFetch.mockResolvedValue({ data: { status: true }, error: null });
    await open("token=tok_abc-123");

    expect(authFetch).not.toHaveBeenCalled();
    await press("Reset my second factor");

    expect(authFetch).toHaveBeenCalledTimes(1);
    const [path, init] = authFetch.mock.calls[0];
    expect(path).toBe("/two-factor-recovery/confirm");
    expect(init.method).toBe("POST");
    expect(recoveryConfirmBodySchema.parse(init.body)).toEqual({
      token: "tok_abc-123",
    });
    expect(window.location.search).toBe("");
    expect(container.querySelector("h1")?.textContent).toBe(
      "Two-factor is reset",
    );
    expect(container.textContent).toContain(
      "Sign in with your password to set up a new authenticator.",
    );
    expect(container.querySelector('a[href="/auth/signin"]')).not.toBeNull();
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.textContent).toBe("Two-factor is reset");
  });

  it("explains a spent or expired link", async () => {
    authFetch.mockResolvedValue({
      data: null,
      error: { status: 400, code: "RECOVERY_LINK_INVALID" },
    });
    await open("token=spent");
    await press("Reset my second factor");

    expect(container.textContent).toContain(
      "This link has expired or was already used",
    );
  });

  it("keeps the button and the link when a limit or a server error answered, so a retry works", async () => {
    await open("token=tok_abc-123");
    for (const status of [429, 503]) {
      authFetch.mockResolvedValueOnce({ data: null, error: { status } });
      await press("Reset my second factor");
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(window.location.search).toBe("?token=tok_abc-123");
    }
    authFetch.mockResolvedValueOnce({ data: { status: true }, error: null });
    await press("Reset my second factor");

    expect(container.textContent).toContain("Two-factor is reset");
  });

  it("offers no button without a token", async () => {
    await open("");
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain(
      "This link has expired or was already used",
    );
  });
});
