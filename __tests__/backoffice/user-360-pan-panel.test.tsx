/**
 * @jest-environment jsdom
 */
/**
 * The User 360 PAN panel shows the name the consultant stated on their PAN, and its Verify
 * PAN door sends the PAN ending, that name and the record's stamp as the reviewed values, parsed by
 * the route's schema.
 */
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

jest.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: (surface: string) => surface === "payouts.manage",
    }),
  }),
);
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
}));
const mockCallOpsDoor = jest.fn(async (_url: string, _body: unknown) => ({}));
jest.mock("../../components/dashboard/backoffice/money/ops-door", () => ({
  callOpsDoor: (url: string, body: unknown) => mockCallOpsDoor(url, body),
}));

import { User360Client } from "@/app/dashboard/(backoffice)/[tree]/users/[userId]/User360Client";
import type { User360 } from "@/lib/backoffice/user-360";
import { verifyPanShape } from "@/schemas/payouts";

const USER_ID = "01a26b24-394c-728c-ba28-7c9d32e27bd6";

beforeAll(() => {
  // The dialog reads a media query and its checkbox measures itself; jsdom has neither.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

function user360(panHolderName: string | null): User360 {
  const none = { rows: [], failed: false };
  return {
    profile: {
      id: USER_ID,
      name: "Asha Rao",
      email: "asha@example.test",
      phone: null,
      image: null,
      role: "USER",
      onboardingCompleted: true,
      createdAt: new Date("2026-11-01T00:00:00Z"),
      city: null,
      country: "IN",
      banned: false,
      banReason: null,
      banExpires: null,
      erasedAt: null,
      expertProfile: {
        id: "01a26b24-394c-728c-ba28-7c9d32e27bd7",
        headline: null,
        verificationStatus: "VERIFIED",
      },
      learnerProfile: null,
      staffProfile: null,
      orgMemberships: [],
    },
    bookings: none,
    payments: none,
    tickets: none,
    reports: none,
    verifications: none,
    pan: {
      state: "PENDING",
      panLast4: "234F",
      panHolderName,
      reviewVersion: "a".repeat(64),
      payoutHolderName: null,
      namesMatch: false,
    },
    panFailed: false,
    sentryIssues: { configured: false, issues: null },
  };
}

function show(panHolderName: string | null) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <User360Client data={user360(panHolderName)} />
    </QueryClientProvider>,
  );
}

it("shows the name stated on the PAN, or that none is", () => {
  show("Asha Rao");
  expect(screen.getByText("Name stated on PAN")).toBeTruthy();
  expect(screen.getAllByText("Asha Rao").length).toBeGreaterThan(0);
});

it("says when no name is stated on the PAN", () => {
  show(null);
  expect(screen.getByText("Not stated")).toBeTruthy();
});

it("Verify PAN sends the PAN ending and the name the panel showed", async () => {
  show("Asha Rao");
  fireEvent.click(screen.getByRole("button", { name: "Verify PAN" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Checked on the IT portal" },
  });
  const buttons = screen.getAllByRole("button", { name: "Verify PAN" });
  fireEvent.click(buttons[buttons.length - 1]);

  await waitFor(() => expect(mockCallOpsDoor).toHaveBeenCalledTimes(1));
  const [url, body] = mockCallOpsDoor.mock.calls[0];
  expect(url).toBe(`/api/admin/users/${USER_ID}/tax-info/verify-pan`);
  expect(z.object(verifyPanShape).parse(body)).toEqual({
    decision: "VERIFY",
    reviewedPanLast4: "234F",
    reviewedPanHolderName: "Asha Rao",
    reviewedPanVersion: "a".repeat(64),
  });
});
