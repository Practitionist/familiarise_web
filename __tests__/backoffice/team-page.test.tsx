/**
 * @vitest-environment jsdom
 */

/**
 * The Team roster: roles in words, and two counts that link to the lists they
 * count: the member's open cases in the Support inbox, and their audit rows
 * from the India day the count starts.
 */

import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
const mockDoor = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: (...a: unknown[]) => mockDoor(...a),
}));

import { TeamPageClient } from "../../app/dashboard/(backoffice)/[tree]/team/TeamPageClient";
import { BackofficeCapabilityProvider } from "../../components/dashboard/backoffice/BackofficeCapabilityProvider";
import { resolveBackofficeCapability } from "../../lib/backoffice/capability";

const member = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name: id,
  email: `${id}@example.test`,
  role: "STAFF",
  banned: false,
  twoFactorEnabled: true,
  lastActiveAt: "2026-12-09T10:00:00.000Z",
  openCases: 0,
  recentActions: 0,
  ...overrides,
});

const originalFetch = global.fetch;
function serve(members: unknown[]) {
  global.fetch = vi.fn(async function (url: string) {
    return {
      ok: true,
      json: async () =>
        url.endsWith("/cancel-impact")
          ? { booked: 0, hosted: 1 }
          : { members, actionsSince: "2026-12-03" },
    };
  }) as unknown as typeof fetch;
}

function renderPage(role: "ADMIN" | "STAFF", viewerId: string) {
  const tree = role === "ADMIN" ? "admin" : "staff";
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={resolveBackofficeCapability(role, tree)!}
        viewerId={viewerId}
      >
        <TeamPageClient />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}
const table = () => within(screen.getByRole("table"));
/** The table once its first rows are in; a list still loading has none. */
const ready = async () => within(await screen.findByRole("table"));
async function rowOf(email: string) {
  const row = (await (await ready()).findByText(email)).closest("tr");
  if (!row) throw new Error(`No row for ${email}`);
  return within(row);
}

afterEach(() => {
  global.fetch = originalFetch;
});

it("names each role in words, never the stored value", async () => {
  serve([member("asha", { role: "ADMIN" }), member("ravi")]);
  renderPage("ADMIN", "asha");
  expect(
    (await rowOf("asha@example.test")).getByText("Admin"),
  ).toBeInTheDocument();
  expect(
    (await rowOf("ravi@example.test")).getByText("Staff"),
  ).toBeInTheDocument();
  expect(table().queryByText(/^(ADMIN|STAFF)$/)).toBeNull();
});

it("has the Open cases and Actions, 7 days columns", async () => {
  serve([member("asha", { role: "ADMIN" })]);
  renderPage("ADMIN", "asha");
  await rowOf("asha@example.test");
  expect(
    table()
      .getAllByRole("columnheader")
      .map((th) => th.textContent)
      .filter(Boolean),
  ).toEqual([
    "Name",
    "Role",
    "2FA",
    "Open cases",
    "Actions, 7 days",
    "Last active",
  ]);
});

it("links a member's open cases to the inbox: Mine for the viewer, All for anyone else", async () => {
  serve([
    member("asha", { role: "ADMIN", openCases: 2 }),
    member("ravi", { openCases: 5 }),
  ]);
  renderPage("ADMIN", "asha");
  expect(
    (await rowOf("asha@example.test")).getByRole("link", { name: "2" }),
  ).toHaveAttribute("href", "/dashboard/admin/support?view=mine");
  expect(
    (await rowOf("ravi@example.test")).getByRole("link", { name: "5" }),
  ).toHaveAttribute("href", "/dashboard/admin/support?view=all");
});

it("links a member's recent actions to the audit log, by operator and from the day the count starts", async () => {
  serve([member("ravi", { recentActions: 7 })]);
  renderPage("ADMIN", "asha");
  expect(
    (await rowOf("ravi@example.test")).getByRole("link", { name: "7" }),
  ).toHaveAttribute(
    "href",
    "/dashboard/admin/money/audit?actorUserId=ravi&since=2026-12-03",
  );
});

it("shows a dash, not a link, for actions the viewer may not read", async () => {
  serve([
    member("ravi", { recentActions: 4 }),
    member("asha", { role: "ADMIN", recentActions: null, openCases: 1 }),
  ]);
  renderPage("STAFF", "ravi");
  const other = await rowOf("asha@example.test");
  expect(other.getByText("—")).toBeInTheDocument();
  expect(other.getAllByRole("link").map((a) => a.textContent)).toEqual(["1"]);
  expect(
    (await rowOf("ravi@example.test")).getByRole("link", { name: "4" }),
  ).toHaveAttribute(
    "href",
    "/dashboard/staff/money/audit?actorUserId=ravi&since=2026-12-03",
  );
});

it("keeps the row actions an admin had, and offers no offboarding", async () => {
  serve([member("ravi")]);
  renderPage("ADMIN", "asha");
  const row = await rowOf("ravi@example.test");
  expect(row.getAllByRole("button").map((b) => b.textContent)).toEqual([
    "Suspend",
    "Reset 2FA",
  ]);
  expect(screen.queryByText(/offboard/i)).toBeNull();
});

it("suspends a member only after CANCEL is typed, says what it cancels, and sends the word", async () => {
  serve([member("ravi")]);
  mockDoor.mockResolvedValue({ ok: true, json: async () => ({}) });
  renderPage("ADMIN", "asha");
  fireEvent.click(
    (await rowOf("ravi@example.test")).getByRole("button", { name: "Suspend" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  expect(
    await dialog.findByText(/cancels 1 upcoming booking: 0 they booked and 1/),
  ).toBeInTheDocument();
  fireEvent.change(
    dialog.getByLabelText("Reason (recorded in the activity log)"),
    {
      target: { value: "Left the company" },
    },
  );
  const suspend = dialog.getByRole("button", { name: "Suspend" });
  expect(suspend).toBeDisabled();
  const type = () =>
    fireEvent.change(dialog.getByLabelText(/to confirm/), {
      target: { value: "CANCEL" },
    });
  type();
  fireEvent.change(dialog.getByLabelText("Suspend for (days)"), {
    target: { value: "14" },
  });
  expect(suspend).toBeDisabled();
  type();
  fireEvent.click(suspend);
  await waitFor(() => expect(mockDoor).toHaveBeenCalledTimes(1));
  expect(JSON.parse(mockDoor.mock.calls[0][1].body)).toEqual({
    action: "suspend",
    suspensionDays: 14,
    reason: "Left the company",
    confirm: "CANCEL",
  });
});
