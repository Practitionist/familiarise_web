/**
 * An account with no password confirms itself by signing in again. The sign-in
 * page sends a signed-in visitor away, so the old session must end first.
 */
import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockSignOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({
  authClient: {},
  useSession: () => ({ data: { user: { id: "u-1", role: "USER" } } }),
}));
vi.mock("@/lib/auth/sign-out", () => ({
  signOutEverywhere: mockSignOut,
  signInHref: () => "/auth/signin?callbackUrl=%2Fonboarding%2Fgate",
}));
vi.mock("@/lib/auth/identity-header", () => ({
  fetchWithIdentity: async (url: string) => {
    const code = url.endsWith("/reauthenticate")
      ? "NO_PASSWORD"
      : "REAUTH_REQUIRED";
    const res = { ok: false, status: 403, json: async () => ({ code }) };
    return { ...res, clone: () => res };
  },
}));

import ReauthProvider from "@/components/auth/ReauthDialog";
import { fetchWithReauth } from "@/lib/auth/reauth-client";

it("signs out before it sends a passwordless account to sign in again", async () => {
  render(<ReauthProvider />);
  void fetchWithReauth("/api/user/u-1", { method: "DELETE" });

  fireEvent.change(await screen.findByLabelText("Password"), {
    target: { value: "x" },
  });
  fireEvent.click(screen.getByRole("button", { name: /confirm|continue/i }));
  fireEvent.click(await screen.findByText("Sign in again"));

  await waitFor(() =>
    expect(mockSignOut).toHaveBeenCalledWith(
      "/auth/signin?callbackUrl=%2Fonboarding%2Fgate",
    ),
  );
});
