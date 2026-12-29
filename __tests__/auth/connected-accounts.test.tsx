/**
 * @vitest-environment jsdom
 */

/** Connecting a provider from settings always says how it ended. */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mockLink = vi.hoisted(() => vi.fn());
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-client", () => ({
  authClient: {
    listAccounts: async () => ({
      data: [{ id: "a1", providerId: "credential" }],
      error: null,
    }),
    linkSocial: (...a: unknown[]) => mockLink(...a),
  },
  useSession: () => ({ data: { user: { email: "asha@example.test" } } }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConnectedAccountsSection } from "@/components/dashboard/account/SignInSecuritySection";

const HREF = "/dashboard/learner/l1/settings/account";
let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => {
    root.render(<ConnectedAccountsSection returnHref={HREF} bare />);
  });
}

beforeEach(() => {
  mockLink.mockReset();
  mockToast.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
});

it("explains a refused connection once and cleans the address", async () => {
  window.history.replaceState(null, "", `${HREF}?error=email_does_not_match`);
  await render();
  expect(mockToast).toHaveBeenCalledTimes(1);
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ variant: "destructive" }),
  );
  expect(window.location.search).toBe("");
});

it("returns a failure to this page and shows one the call itself answers", async () => {
  mockLink.mockResolvedValue({ error: { status: 503 } });
  await render();
  const connect = Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes("Connect"),
  );
  await act(async () => connect?.click());
  expect(mockLink).toHaveBeenCalledWith({
    provider: "google",
    callbackURL: HREF,
    errorCallbackURL: HREF,
  });
  expect(mockToast).toHaveBeenCalledTimes(1);
});
