/**
 * @vitest-environment jsdom
 */

/**
 * The operator's settings page: no Role card and no timezone field (the
 * console always shows India time), and saving the details leaves the stored
 * timezone alone.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/image", () => ({
  __esModule: true,
  default: () => <span role="img" aria-label="photo preview" />,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../lib/auth-client", () => ({
  useSession: () => ({
    data: {
      user: {
        id: "op-1",
        name: "Asha",
        email: "asha@example.test",
        image: null,
        phone: "",
        address: "",
        role: "STAFF",
        timezone: "Asia/Kolkata",
      },
    },
  }),
}));
const mockSave = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...args: unknown[]) => mockSave(...args),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ basePath: "/dashboard/staff" }),
  }),
);
// The sections this page only hosts; the account details form is the real one.
vi.mock("../../components/dashboard/account", async () => ({
  AccountDetailsSection: (
    await vi.importActual<
      typeof import("../../components/dashboard/account/AccountDetailsSection")
    >("../../components/dashboard/account/AccountDetailsSection")
  ).AccountDetailsSection,
  PasswordSection: () => <p>password section</p>,
  SessionsSection: () => <p>sessions section</p>,
  ConnectedAccountsSection: () => <p>connected accounts section</p>,
  ConsentSection: () => <p>consent section</p>,
}));
vi.mock("../../components/auth/TwoFactorSettings", () => ({
  TwoFactorSettings: () => <p>two-factor section</p>,
}));
vi.mock("../../components/notifications/NotificationPreferencesPanel", () => ({
  NotificationPreferencesPanel: () => <p>notification section</p>,
}));

import SettingsPage from "../../app/dashboard/(backoffice)/[tree]/settings/SettingsPageClient";
import { AccountDetailsSection } from "../../components/dashboard/account/AccountDetailsSection";

beforeEach(() => {
  vi.clearAllMocks();
  mockSave.mockResolvedValue({ ok: true, json: async () => ({}) });
});
afterEach(() => vi.restoreAllMocks());

it("has no Role card and no timezone field", () => {
  render(<SettingsPage />);
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    /^Settings$/,
  );
  expect(screen.getByLabelText("Full name")).toBeInTheDocument();
  expect(screen.queryByText(/Role/)).toBeNull();
  expect(screen.queryByText(/STAFF/)).toBeNull();
  expect(screen.queryByText(/timezone/i)).toBeNull();
  // The rest of the page is still there.
  for (const section of [
    "two-factor section",
    "password section",
    "sessions section",
    "notification section",
    "consent section",
  ]) {
    expect(screen.getByText(section)).toBeInTheDocument();
  }
});

it("draws the two-factor block, written for a dark page, on a dark panel", () => {
  render(<SettingsPage />);
  // Its headings and buttons are white, so they need the dark surface under them.
  const panel = screen.getByText("two-factor section").parentElement;
  expect(panel).toHaveClass("bg-neutral-950", "text-white");
  // The rest of the card stays on the light surface.
  expect(screen.getByText("password section").parentElement).not.toHaveClass(
    "bg-neutral-950",
  );
});

it("saves the details without a timezone, so the stored one is left alone", async () => {
  render(<SettingsPage />);
  fireEvent.change(screen.getByLabelText("Full name"), {
    target: { value: "Asha Rao" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
  const [url, init] = mockSave.mock.calls[0] as [string, RequestInit];
  expect(url).toBe("/api/user/op-1");
  expect(JSON.parse(String(init.body))).toEqual({
    name: "Asha Rao",
    phone: "",
    address: "",
  });
});

it("the personal dashboards keep the timezone field and send it", async () => {
  // The field lists every zone the runtime knows, about 400 options; two are enough here.
  vi.spyOn(Intl, "supportedValuesOf").mockReturnValue([
    "Asia/Kolkata",
    "Europe/London",
  ]);
  render(<AccountDetailsSection />);
  expect(screen.getByText("Timezone")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Full name"), {
    target: { value: "Asha Rao" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
  const [, init] = mockSave.mock.calls[0] as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toMatchObject({
    currentTimezone: "Asia/Kolkata",
  });
});
