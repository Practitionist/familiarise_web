/**
 * @jest-environment jsdom
 */

/** The operator's consent step: role-neutral words, the policy it rests on, and a way out. */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { OperatorConsentGate } from "@/components/dashboard/backoffice/OperatorConsentGate";

const mockSignOut = jest.fn();
jest.mock("@/lib/auth/sign-out", () => ({
  signOutEverywhere: () => mockSignOut(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: jest.fn() }),
}));

function renderGate() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <OperatorConsentGate />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn();
});
afterEach(cleanup);

it("asks an admin and a member of staff in the same words", () => {
  renderGate();
  const dialog = screen.getByRole("alertdialog");
  expect(dialog.textContent).toContain(
    "To work in the Familiarise back office",
  );
  expect(dialog.textContent).not.toMatch(/member of staff/i);
});

it("links the policy the consent rests on", () => {
  renderGate();
  const policy = screen.getByRole("link", { name: /Privacy Policy/ });
  expect(policy.getAttribute("href")).toBe("/privacy");
  expect(policy.getAttribute("target")).toBe("_blank");
});

it("lets someone who will not agree sign out, without recording consent", () => {
  renderGate();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(mockSignOut).toHaveBeenCalledTimes(1);
  expect(global.fetch).not.toHaveBeenCalled();
});
