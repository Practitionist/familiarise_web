/**
 * Someone who does not want to finish onboarding can delete the account from
 * the gate, through the same door and typed confirmation as Settings.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockFetch = vi.hoisted(() => vi.fn());
const mockSignOut = vi.hoisted(() => vi.fn());
const mockComplete = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "u-1", email: "asha@example.com" } },
  }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockFetch(...args),
}));
vi.mock("@/lib/auth/sign-out", () => ({
  signOutEverywhere: (...args: unknown[]) => mockSignOut(...args),
}));
vi.mock("@/actions/onboarding-gate.action", () => ({
  completeOnboardingGateAction: mockComplete,
}));

import { stubResizeObserver } from "../fixtures/availability-editor";
import { OnboardingGateForm } from "@/components/onboarding/OnboardingGateForm";

beforeEach(() => {
  vi.clearAllMocks();
  stubResizeObserver();
  // The dialog reads the screen width, which jsdom does not answer.
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

it("deletes from the gate once the email is typed, then signs out", async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ message: "Your account is closed." }),
  });
  render(<OnboardingGateForm callbackUrl="/dashboard" />);

  fireEvent.click(screen.getByRole("button", { name: "Delete my account" }));
  const confirm = await screen.findByRole("button", {
    name: "Delete my account",
  });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "asha@example.com" },
  });
  fireEvent.click(confirm);

  await waitFor(() => expect(mockSignOut).toHaveBeenCalledWith("/"));
  expect(mockFetch).toHaveBeenCalledWith("/api/user/u-1", {
    method: "DELETE",
  });
  // The dialog sits inside the gate's form, whose submit would onboard the person.
  expect(mockComplete).not.toHaveBeenCalled();
});
