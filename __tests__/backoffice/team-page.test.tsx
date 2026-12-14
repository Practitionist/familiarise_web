/**
 * @jest-environment jsdom
 */

/**
 * The Team roster: roles in words, and two counts that link to the lists they
 * count: the member's open cases in the Support inbox, and their audit rows
 * from the India day the count starts.
 */

import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("../../lib/auth/reauth-client", () => ({
  fetchWithReauth: jest.fn(),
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
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => ({ members, actionsSince: "2026-12-03" }),
  })) as unknown as typeof fetch;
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
