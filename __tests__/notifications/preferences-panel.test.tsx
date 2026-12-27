/**
 * The notification settings panel: labelled switches, an optimistic save that
 * rolls back on failure, a per-control pending lock and role-filtered
 * categories.
 */

import { beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

type SessionUser = {
  id: string;
  role?: string;
  expertProfileId?: string;
  learnerProfileId?: string;
  organizationMemberships?: { organizationName: string }[];
};

let mockUser: SessionUser = vi.hoisted(() => ({ id: "u1", role: "LEARNER" }));
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: mockUser } }),
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
// The quiet-hours save bar warns before an in-app link leaves unsaved times.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { NotificationPreferencesPanel } from "@/components/notifications/NotificationPreferencesPanel";

let putResponse: () => Promise<Partial<Response>>;
let stored: Record<string, unknown>;

beforeEach(() => {
  mockUser = { id: "u1", role: "LEARNER" };
  stored = {};
  putResponse = async () => ({ ok: true, json: async () => stored });
  global.fetch = vi.fn((_url: string, init?: RequestInit) =>
    init?.method === "PUT"
      ? putResponse()
      : Promise.resolve({ ok: true, json: async () => stored }),
  ) as unknown as typeof fetch;
});

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NotificationPreferencesPanel />
    </QueryClientProvider>,
  );
}

it("labels every switch and disables, not hides, children when optional notifications are off", async () => {
  stored = { allNotifications: false };
  renderPanel();
  const master = await screen.findByRole("switch", {
    name: "Optional notifications",
  });
  expect(master).toBeEnabled();
  expect(screen.getByLabelText("Email notifications")).toBeDisabled();
  expect(screen.getByRole("switch", { name: "Support Cases" })).toBeDisabled();
  expect(screen.queryByText(/push/i)).toBeNull();
});

it("saves optimistically, locks only the pending switch, and rolls back on a 500", async () => {
  let fail: (res: Partial<Response>) => void = () => {};
  putResponse = () => new Promise((resolve) => (fail = resolve));
  renderPanel();

  const email = await screen.findByRole("switch", {
    name: "Email notifications",
  });
  expect(email).toBeChecked();
  fireEvent.click(email);

  await waitFor(() => expect(email).not.toBeChecked());
  expect(email).toBeDisabled();
  expect(
    screen.getByRole("switch", { name: "In-app notifications" }),
  ).toBeEnabled();

  fail({ ok: false, status: 500, json: async () => ({}) });

  await waitFor(() => expect(email).toBeChecked());
  expect(email).toBeEnabled();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ variant: "destructive" }),
  );
});

it.each([
  [
    "learner",
    { role: "LEARNER" },
    ["Bookings & sessions"],
    ["Hold planning reminders", "Billing & payouts"],
  ],
  [
    "expert",
    { role: "USER", expertProfileId: "cp1" },
    ["Bookings & sessions", "Hold planning reminders"],
    ["Billing & payouts"],
  ],
  [
    "org operator",
    {
      role: "ORG_OPERATOR",
      organizationMemberships: [{ organizationName: "Acme" }],
    },
    ["Support Cases", "Billing & payouts"],
    ["Bookings & sessions", "Trial sessions", "Hold planning reminders"],
  ],
])(
  "shows a %s only the categories it can receive",
  async (_who, user, shown, hidden) => {
    mockUser = { id: "u1", ...user };
    renderPanel();
    for (const name of shown) {
      expect(await screen.findByRole("switch", { name })).toBeInTheDocument();
    }
    for (const name of hidden) {
      expect(screen.queryByRole("switch", { name })).toBeNull();
    }
  },
);

it("has no marketing switch and points marketing to the consent section", async () => {
  mockUser = { id: "u1", role: "LEARNER", learnerProfileId: "ce1" };
  renderPanel();
  await screen.findByRole("switch", { name: "Optional notifications" });
  expect(screen.queryByRole("switch", { name: /marketing/i })).toBeNull();
  expect(
    screen.getByRole("link", { name: "Data consent & privacy rights" }),
  ).toHaveAttribute(
    "href",
    "/dashboard/learner/ce1/settings/account#data-consent",
  );
});

it("lists every notice that still arrives as short items for the viewer's role", async () => {
  mockUser = { id: "u1", role: "USER", expertProfileId: "cp1" };
  renderPanel();
  await screen.findByRole("switch", { name: "Optional notifications" });
  const block = screen.getByTestId("notification-always-sent");
  const items = within(block)
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(items).toEqual([
    "Account and security notices, moderation decisions, profile verification updates and decisions on your blog articles",
    "For your own bookings, by email: booking confirmations, payment links, receipts, refunds, cancellations, trial updates, mentorship updates, session updates and the day-before reminder",
    "Invitations you must answer, by email",
    expect.stringMatching(
      /^Changes someone else makes to your booking or your co-hosting: /,
    ),
  ]);
  const master = document.getElementById(
    "notification-allNotifications-description",
  )?.textContent;
  expect(master).not.toContain("account, security");
});

it("says the bookings switch also covers notices about recording and product file uploads", async () => {
  mockUser = { id: "u1", role: "USER", expertProfileId: "cp1" };
  renderPanel();
  const bookings = await screen.findByRole("switch", {
    name: "Bookings & sessions",
  });
  const described = document.getElementById(
    bookings.getAttribute("aria-describedby") ?? "",
  )?.textContent;
  expect(described).toContain("recording and product file uploads");
});

it("the email switch and the bookings and payments switches name the service mail they never turn off", async () => {
  mockUser = { id: "u1", role: "USER", expertProfileId: "cp1" };
  renderPanel();
  const described = async (name: string) => {
    const control = await screen.findByRole("switch", { name });
    return document.getElementById(
      control.getAttribute("aria-describedby") ?? "",
    )?.textContent;
  };
  expect(await described("Email notifications")).toContain(
    "Booking confirmations, payment links, receipts, refunds, cancellations, trial updates, mentorship updates, session updates and the day-before reminder for your own bookings still arrive",
  );
  expect(await described("Bookings & sessions")).toContain(
    "Booking confirmations, cancellations, session updates and the day-before reminder for your own bookings are always emailed",
  );
  expect(await described("Payments & earnings")).toContain(
    "Payment links, receipts and refunds for your own bookings are always emailed",
  );
  expect(await described("Trial sessions")).toContain(
    "Trial updates for your own bookings are always emailed",
  );
  expect(await described("Mentorships")).toContain(
    "Mentorship updates for your own bookings are always emailed",
  );
  expect(await described("Support Cases")).toMatch(/^Turns off /);
});

it("every category switch says its in-app alerts stop with its emails", async () => {
  mockUser = { id: "u1", role: "USER", expertProfileId: "cp1" };
  renderPanel();
  await screen.findByRole("switch", { name: "Bookings & sessions" });
  const sentence =
    "Turning this off stops its in-app alerts too, not only its emails.";
  for (const name of [
    "Bookings & sessions",
    "Payments & earnings",
    "Support Cases",
    "Feedback & reviews",
    "Trial sessions",
    "Mentorships",
  ]) {
    const control = screen.getByRole("switch", { name });
    expect(
      document.getElementById(control.getAttribute("aria-describedby") ?? "")
        ?.textContent,
    ).toContain(sentence);
  }
});

it("a learner on a staff account sees the always-emailed booking line", async () => {
  mockUser = { id: "u1", role: "STAFF", learnerProfileId: "ce1" };
  renderPanel();
  await screen.findByRole("switch", { name: "Optional notifications" });
  const items = within(screen.getByTestId("notification-always-sent"))
    .getAllByRole("listitem")
    .map((li) => li.textContent);
  expect(items).toContainEqual(
    expect.stringMatching(/^For your own bookings, by email: /),
  );
});

it("the membership and feedback switches say which emails always arrive", async () => {
  mockUser = {
    id: "u1",
    role: "USER",
    expertProfileId: "cp1",
    organizationMemberships: [{ organizationName: "Acme" }],
  };
  renderPanel();
  const described = async (name: string) => {
    const control = await screen.findByRole("switch", { name });
    return document.getElementById(
      control.getAttribute("aria-describedby") ?? "",
    )?.textContent;
  };
  expect(await described("Membership")).toContain(
    "Invitation and membership-change emails always arrive",
  );
  expect(await described("Feedback & reviews")).toContain(
    "Moderation decision emails always arrive",
  );
});

it("says Saved once a switch is stored", async () => {
  renderPanel();
  fireEvent.click(
    await screen.findByRole("switch", { name: "Email notifications" }),
  );
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({ title: "Saved" }),
  );
});

it("keeps typed quiet hours until Save changes, and refuses equal times with the reason", async () => {
  mockUser = { id: "u1", role: "USER", expertProfileId: "cp1" };
  stored = { quietHoursEnabled: true, quietHoursTimezone: "Asia/Kolkata" };
  renderPanel();
  const start = await screen.findByLabelText("Start time");
  const puts = () =>
    vi
      .mocked(global.fetch)
      .mock.calls.filter(([, init]) => init?.method === "PUT");

  fireEvent.change(start, { target: { value: "08:00" } });
  fireEvent.blur(start);
  expect(puts()).toHaveLength(0);
  expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
  expect(
    screen.getAllByText("Quiet hours must start and end at different times."),
  ).not.toHaveLength(0);

  fireEvent.change(start, { target: { value: "23:00" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(JSON.parse(String(puts()[0]?.[1]?.body))).toEqual({
    quietHoursStart: "23:00",
  });
});
