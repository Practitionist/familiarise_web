/**
 * @vitest-environment jsdom
 */

/** Sending documents refreshes every read of the standing, without reloading the page. */

import { afterEach, expect, it, vi } from "vitest";
import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TExpertProfile } from "@/types/expert";

vi.mock("next/navigation", () => ({ useParams: () => ({ expertId: "ep-1" }) }));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } } }),
}));
vi.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("@/components/verification/ExpertVerificationForm", () => ({
  default: ({ onNext }: { onNext: (data: object) => void }) => (
    <button type="button" onClick={() => onNext({})}>
      send documents
    </button>
  ),
}));

import { VerificationSection } from "@/app/dashboard/expert/[expertId]/(features)/settings/sections/VerificationSection";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const expert = {
  id: "ep-1",
  userId: "u1",
  verificationStatus: "REJECTED",
  user: { linkedinUrl: null },
} as unknown as TExpertProfile;

it("shows the reason and each document's feedback, then refetches on submit", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url === "/api/verification/status"
          ? {
              success: true,
              data: {
                verificationStatus: "REJECTED",
                latestRequest: {
                  rejectionReason: "The scan is cut off.",
                  documents: [
                    {
                      id: "d1",
                      fileName: "id.pdf",
                      isValid: false,
                      issue: "MISSING_PAGE",
                      staffFeedback: "Send page two.",
                    },
                    { id: "d2", fileName: "degree.pdf", isValid: true },
                  ],
                },
              },
            }
          : { success: true },
    })),
  );
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");

  render(
    <QueryClientProvider client={client}>
      <VerificationSection expert={expert} />
    </QueryClientProvider>,
  );

  expect(await screen.findByText("The scan is cut off.")).toBeTruthy();
  expect(screen.getByText("id.pdf")).toBeTruthy();
  expect(screen.getByText(/A page is missing/)).toBeTruthy();
  expect(screen.getByText("Send page two.")).toBeTruthy();
  expect(screen.getByText("degree.pdf")).toBeTruthy();
  expect(
    screen.getByRole("link", { name: "Update your profile" }),
  ).toHaveAttribute("href", "/dashboard/expert/ep-1/settings/profile");

  fireEvent.click(
    screen.getByRole("button", { name: "Resubmit for verification" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "send documents" }),
  );

  await waitFor(() =>
    expect(invalidate.mock.calls.map(([f]) => f?.queryKey)).toEqual([
      ["expert-settings", "ep-1"],
      ["expert-data", "ep-1"],
      ["verification-status", "u1"],
    ]),
  );
});
