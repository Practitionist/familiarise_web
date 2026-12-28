import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockReplace = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => "");

// The session-backed zone hook loads the auth client, which jsdom cannot import.
vi.mock("@/lib/time/use-viewer-zone", () => ({
  useViewerZone: () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: vi.fn() }),
  usePathname: () => "/dashboard/organization/org-1/appointments",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

// React 18.3 has no `use`; the audit page unwraps its params promise with it.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ orgId: "org-1" }),
}));

vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ role: "OWNER", can: () => true }),
  useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
}));

import AuditLogPage from "@/app/dashboard/organization/[orgId]/audit/page";
import { MemberSpendPanel } from "@/app/dashboard/organization/[orgId]/reimbursements/MemberSpendPanel";
import { AppointmentsPageClient } from "@/app/dashboard/organization/[orgId]/appointments/AppointmentsPageClient";

const fetchMock = vi.fn();

beforeEach(() => {
  mockReplace.mockReset();
  mockSearch = "";
  fetchMock.mockReset();
  fetchMock.mockImplementation(async function () {
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        rows: [],
        nextCursor: null,
        items: [],
        total: 0,
        page: 1,
        perPage: 20,
        totalPaise: 0,
        totalRefundedPaise: 0,
        totalNetPaise: 0,
        byMember: [],
      }),
    };
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}

/** Picks 10 Nov 2026 as a one-day custom range in the date menu. */
function pickOneDay() {
  fireEvent.click(screen.getByRole("button", { name: "Date: Any date" }));
  fireEvent.click(screen.getByRole("button", { name: "Custom range…" }));
  fireEvent.change(screen.getByLabelText("From"), {
    target: { value: "2026-11-10" },
  });
  fireEvent.change(screen.getByLabelText("To"), {
    target: { value: "2026-11-10" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
}

// 10 Nov 2026 as a whole day in the mocked Kolkata viewer zone.
const DAY_FROM = "2026-11-09T18:30:00.000Z";
const DAY_TO = "2026-11-10T18:29:59.999Z";

function lastQuery(path: string): URLSearchParams {
  const call = fetchMock.mock.calls
    .map((c) => String(c[0]))
    .filter((u) => u.startsWith(path))
    .pop();
  return new URL(call ?? path, "http://localhost").searchParams;
}

describe("org audit filter row", () => {
  it("sends a picked day as local-day instants and clears back", async () => {
    renderWithQuery(
      <AuditLogPage params={Promise.resolve({ orgId: "org-1" })} />,
    );
    pickOneDay();
    await waitFor(() =>
      expect(lastQuery("/api/organizations/org-1/audit?").get("from")).toBe(
        DAY_FROM,
      ),
    );
    expect(lastQuery("/api/organizations/org-1/audit?").get("to")).toBe(DAY_TO);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() =>
      expect(lastQuery("/api/organizations/org-1/audit?").has("from")).toBe(
        false,
      ),
    );
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
  });
});

describe("member spend month filter", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      now: new Date("2026-11-20T06:00:00.000Z"),
      shouldAdvanceTime: true,
    });
    // Radix Select scrolls its open list; jsdom has no layout.
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
  });
  afterEach(() => vi.useRealTimers());

  it("sends an India month to the list and the CSV export", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        items: [],
        total: 1,
        page: 1,
        perPage: 20,
        totalRefundedPaise: 0,
        totalNetPaise: 5000,
        byMember: [
          {
            userId: "u-1",
            name: "Priya",
            email: null,
            netReimbursablePaise: 5000,
            paymentCount: 1,
          },
        ],
      }),
    );
    renderWithQuery(<MemberSpendPanel orgId="org-1" />);
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Month" }), {
      key: "ArrowDown",
    });
    fireEvent.click(
      await screen.findByRole("option", { name: "October 2026" }),
    );
    // October in India, from its first instant to its last.
    const from = "2026-09-30T18:30:00.000Z";
    const to = "2026-10-31T18:29:59.999Z";
    await waitFor(() =>
      expect(
        lastQuery("/api/organizations/org-1/reimbursements?").get("from"),
      ).toBe(from),
    );
    expect(
      lastQuery("/api/organizations/org-1/reimbursements?").get("to"),
    ).toBe(to);

    const href = screen
      .getByRole("link", { name: /Download CSV of who you owe/ })
      .getAttribute("href");
    const exportParams = new URL(href ?? "", "http://localhost").searchParams;
    expect(exportParams.get("from")).toBe(from);
    expect(exportParams.get("to")).toBe(to);
  });
});

describe("org appointments filter row", () => {
  it("keeps search, Type and Status inside the search landmark", () => {
    renderWithQuery(<AppointmentsPageClient orgId="org-1" />);
    const landmark = screen.getByRole("search", {
      name: "Filter organization appointments",
    });
    expect(
      screen.getByRole("searchbox", {
        name: "Search by person or session",
      }),
    ).toHaveAttribute("placeholder", "Search by person or session");
    for (const name of ["Type", "Status"]) {
      expect(landmark).toContainElement(screen.getByRole("combobox", { name }));
    }
  });

  it("shows a booking with its day, time and both people", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({
        items: [
          {
            id: "appt-1",
            appointmentType: "CONSULTATION",
            createdAt: "2026-11-01T00:00:00.000Z",
            organizationId: "org-1",
            occurrences: [
              {
                id: "o-1",
                startsAt: "2026-11-10T09:30:00.000Z",
                endsAt: "2026-11-10T10:00:00.000Z",
                isTentative: false,
                completionStatus: "SCHEDULED",
              },
            ],
            consultation: {
              status: "APPROVED",
              consultationPlan: {
                title: "Mock interview",
                expertProfile: { user: { name: "Meera" } },
              },
              requestedBy: {
                user: { id: "u-1", name: "Priya", email: "p@x.test" },
              },
            },
            mentorship: null,
            webinar: null,
            class: null,
          },
        ],
        total: 1,
        page: 1,
        perPage: 20,
      }),
    );
    renderWithQuery(<AppointmentsPageClient orgId="org-1" />);

    expect(
      await screen.findByRole("link", { name: "Mock interview" }),
    ).toHaveAttribute(
      "href",
      "/dashboard/organization/org-1/appointments/appt-1",
    );
    expect(screen.getByText("10 Nov 2026")).toBeTruthy();
    expect(
      screen.getByText("One-to-one call · Priya, with Meera"),
    ).toBeTruthy();
  });

  it("clears a URL type filter and resets the page", () => {
    mockSearch = "appointmentType=WEBINAR&page=3";
    renderWithQuery(<AppointmentsPageClient orgId="org-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(mockReplace).toHaveBeenCalledWith(
      "/dashboard/organization/org-1/appointments?",
      { scroll: false },
    );
  });
});

it("lists a trial on the organisation's plan with who, when, which plan and the status", async () => {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => ({
      items: [
        {
          id: "appt-trial",
          appointmentType: "TRIAL",
          createdAt: "2026-11-01T00:00:00Z",
          organizationId: null,
          occurrences: [
            {
              id: "occ-1",
              startsAt: "2099-11-10T04:30:00Z",
              endsAt: "2099-11-10T05:00:00Z",
              isTentative: false,
              completionStatus: "SCHEDULED",
            },
          ],
          consultation: null,
          mentorship: null,
          webinar: null,
          class: null,
          trial: {
            status: "SCHEDULED",
            mentorshipPlan: { title: "Career mentorship" },
            expertProfile: { user: { name: "Arjun" } },
            learnerProfile: {
              user: { id: "u-1", name: "Riya", email: "riya@example.com" },
            },
          },
        },
      ],
      total: 1,
      page: 1,
      perPage: 20,
    }),
  });
  renderWithQuery(<AppointmentsPageClient orgId="org-1" />);

  expect(await screen.findByText("Career mentorship")).toBeInTheDocument();
  expect(screen.getByText("Trial · Riya, with Arjun")).toBeInTheDocument();
  expect(screen.getByText("10 Nov 2099")).toBeInTheDocument();
  expect(screen.getByText("Confirmed")).toBeInTheDocument();
});
