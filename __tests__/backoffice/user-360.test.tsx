/**
 * @vitest-environment jsdom
 */

/**
 * User 360: the header names the person with copyable email, phone and id;
 * "Open case" is the one button and opening their dashboard sits in the
 * overflow menu for an admin only; staff see no error lookup; the Expert tab
 * is for an account with an expert profile; each tab links to its full list.
 */

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { z } from "zod";

const mockPush = vi.hoisted(() => vi.fn());
const mockLoadPage = vi.hoisted(() => vi.fn());
vi.mock("../../lib/navigation/history", async (original) => ({
  ...(await original<typeof import("../../lib/navigation/history")>()),
  loadPage: (target: string) => mockLoadPage(target),
}));
const mockRefresh = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => new URLSearchParams());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  usePathname: () => "/dashboard/admin/users/u-1",
  useSearchParams: () => mockSearch,
}));
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "../../components/dashboard/backoffice/support/StaffSupportComposeDialog",
  () => ({
    StaffSupportComposeDialog: ({
      initial,
    }: {
      initial?: { user: { id: string; email: string | null } };
    }) => (
      <div role="dialog" aria-label="Compose a case">
        {initial?.user.id} {initial?.user.email}
      </div>
    ),
  }),
);

import { User360Client } from "../../app/dashboard/(backoffice)/[tree]/users/[userId]/User360Client";
import { BackofficeCapabilityProvider } from "../../components/dashboard/backoffice/BackofficeCapabilityProvider";
import { resolveBackofficeCapability } from "../../lib/backoffice/capability";
import { opsReasonSchema } from "../../lib/backoffice/ops-reason";
import type { User360 } from "../../lib/backoffice/user-360";
import { viewDashboardShape } from "../../lib/dashboard/dashboard-view";
import { refuseNextWriteAsStale } from "../fixtures/stale-sign-in";

// jsdom has no media queries or ResizeObserver; the dialogs and radios read them.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const AT = new Date("2026-03-03T04:00:00.000Z");
const EMAIL = "priya@example.test";

function person(over: Partial<User360["profile"]> = {}): User360 {
  return {
    profile: {
      id: "u-1",
      name: "Priya Anderson",
      email: EMAIL,
      phone: "+919876543210",
      image: null,
      role: "USER",
      onboardingCompleted: true,
      createdAt: AT,
      city: "Pune",
      country: "India",
      banned: false,
      banReason: null,
      banExpires: null,
      erasedAt: null,
      expertProfile: null,
      learnerProfile: { id: "lp-1" },
      staffProfile: null,
      orgMemberships: [],
      ...over,
    },
    status: { state: "ACTIVE", until: null },
    overview: {
      openCases: 2,
      upcomingBookings: 3,
      lastPayment: {
        id: "pay-row-9",
        amountPaise: 120_000,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        createdAt: AT,
      },
    },
  };
}
const expert = () =>
  person({
    expertProfile: {
      id: "ep-1",
      headline: null,
      verificationStatus: "VERIFIED",
    },
  });

const SECTIONS: Record<string, unknown> = {
  bookings: {
    rows: [
      {
        id: "seat-1",
        appointmentId: "appt-1",
        title: "Career sprint",
        type: "MENTORSHIP",
        role: "LEARNER",
        status: "CONFIRMED",
        // 17:00 on 24 Dec in India.
        sessionAt: "2026-12-24T11:30:00.000Z",
        amountPaise: 150_000,
        currency: "INR",
      },
    ],
  },
  payments: {
    rows: [
      {
        id: "pay-row-9",
        amountPaise: 120_000,
        currency: "INR",
        paymentStatus: "SUCCEEDED",
        paymentGateway: "RAZORPAY",
        createdAt: "2026-12-01T04:00:00.000Z",
      },
    ],
  },
  cases: {
    rows: [
      {
        id: "case-1",
        referenceNumber: "FAM-2026-000123",
        title: "Refund not received",
        status: "OPEN",
        priority: "MEDIUM",
        createdAt: "2026-12-01T04:00:00.000Z",
      },
    ],
  },
  reports: {
    rows: [
      {
        id: "rep-1",
        type: "MESSAGE",
        status: "PENDING",
        reason: "HARASSMENT",
        createdAt: "2026-12-01T04:00:00.000Z",
      },
    ],
  },
  expert: {
    expertProfileId: "ep-1",
    earnings: { pendingPaise: 123_400, paidPaise: 5_000_000 },
    payouts: [
      {
        id: "po-1",
        amountPaise: 5_000_000,
        currency: "INR",
        status: "COMPLETED",
        createdAt: "2026-12-01T04:00:00.000Z",
        processedAt: "2026-12-02T04:00:00.000Z",
      },
    ],
    verifications: [
      {
        id: "ver-1",
        status: "APPROVED",
        submittedAt: "2026-11-01T04:00:00.000Z",
        reviewedAt: "2026-11-02T04:00:00.000Z",
        documents: 2,
      },
    ],
    pan: null,
    panFailed: false,
    strikes: {
      windowDays: 90,
      count: 3,
      reviewAt: 3,
      recent: [
        {
          at: "2026-12-05T04:00:00.000Z",
          cause: "EXPERT_CANCEL",
          planTitle: "Systems",
          sessionAt: null,
        },
      ],
    },
    collaborations: [
      {
        id: "col-1",
        planType: "webinar",
        planTitle: "Systems",
        organizationName: "Academy",
        roleLabel: "Co-host",
        sharePercent: 25,
        status: "ACCEPTED",
        acceptedAt: "2026-11-01T04:00:00.000Z",
        endedAt: null,
        endedBy: null,
      },
    ],
  },
  errors: {
    configured: true,
    issues: [
      {
        shortId: "WEB-5Y",
        title: "TypeError in checkout",
        permalink: "https://errors.example/WEB-5Y",
        level: "error",
      },
    ],
  },
};

const originalFetch = global.fetch;
let requests: { url: string; init?: RequestInit }[] = [];
function serve() {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    const section = /\/sections\/(\w+)$/.exec(url)?.[1];
    return {
      ok: true,
      json: async () => (section ? SECTIONS[section] : {}),
    };
  }) as unknown as typeof fetch;
}
const sectionRequests = () =>
  requests.map((r) => r.url).filter((url) => url.includes("/sections/"));

function renderPage(
  data: User360,
  role: "ADMIN" | "STAFF" = "ADMIN",
  search = "",
) {
  mockSearch = new URLSearchParams(search);
  const tree = role === "ADMIN" ? "admin" : "staff";
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider
        value={resolveBackofficeCapability(role, tree)!}
        viewerId="op-1"
      >
        <User360Client data={data} />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

const header = () => within(screen.getByRole("banner"));
// Radix opens its trigger on Enter, the keyboard path the menu must support.
const openMenu = () =>
  fireEvent.keyDown(header().getByRole("button", { name: "More actions" }), {
    key: "Enter",
  });
const menuItems = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent);
const table = () => within(screen.getByRole("table"));
/** The table once its first rows are in; a list still loading has none. */
const ready = async () => within(await screen.findByRole("table"));
const hrefOf = (name: string | RegExp) =>
  screen.getByRole("link", { name }).getAttribute("href");

beforeEach(() => {
  vi.clearAllMocks();
  serve();
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("the header", () => {
  it("names the person, their roles, status and join date, with the email, phone and id each copyable", () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderPage(expert());

    expect(header().getByRole("heading", { level: 1 })).toHaveTextContent(
      "Priya Anderson",
    );
    // Both personas come from the profiles, not the stored role.
    expect(header().getByText("Expert, Learner")).toBeInTheDocument();
    expect(header().getByText("Active")).toBeInTheDocument();
    expect(header().getByText(/Joined/)).toHaveTextContent("Joined 3 Mar 2026");

    for (const [label, value] of [
      ["Copy email", EMAIL],
      ["Copy phone", "+919876543210"],
      ["Copy user id", "u-1"],
    ]) {
      fireEvent.click(header().getByRole("button", { name: label }));
      expect(writeText).toHaveBeenLastCalledWith(value);
    }
  });

  it("shows a suspension with the day it ends", () => {
    renderPage({
      ...person(),
      status: { state: "SUSPENDED", until: "2026-12-20T18:30:00.000Z" },
    });
    expect(
      header().getByText("Suspended until 21 Dec 2026"),
    ).toBeInTheDocument();
  });

  it("has Open case as its first button, and it opens the composer with the person filled in", () => {
    renderPage(expert());
    const buttons = header()
      .getAllByRole("button")
      .filter(
        (button) => !button.getAttribute("aria-label")?.startsWith("Copy"),
      );
    expect(buttons[0]).toHaveTextContent("Open case");
    expect(buttons.map((b) => b.textContent)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/impersonate|dashboard/i)]),
    );

    fireEvent.click(buttons[0]);
    expect(
      screen.getByRole("dialog", { name: "Compose a case" }),
    ).toHaveTextContent(`u-1 ${EMAIL}`);
  });
});

describe("the overflow menu", () => {
  it("holds one dashboard link per dashboard the person has, then Trace and the error lookup", () => {
    renderPage(expert());
    expect(screen.queryByText(/View expert dashboard/)).toBeNull();
    openMenu();
    expect(menuItems()).toEqual([
      "View expert dashboard",
      "View learner dashboard",
      "Open in Trace",
      "Errors for this user",
    ]);
    expect(
      screen.getByRole("menuitem", { name: "Open in Trace" }),
    ).toHaveAttribute("href", "/dashboard/admin/trace?kind=user&id=u-1");
  });

  it("offers only the dashboard the person has", () => {
    renderPage(person());
    openMenu();
    expect(menuItems()).toEqual([
      "View learner dashboard",
      "Open in Trace",
      "Errors for this user",
    ]);
  });

  it("opens the dashboard through the audited action, with the reason", async () => {
    global.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(input), init });
        return {
          ok: true,
          json: async () => ({ href: "/dashboard/expert/ep-1/home" }),
        };
      },
    ) as unknown as typeof fetch;
    renderPage(expert());
    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "View expert dashboard" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Open Priya Anderson's dashboard?",
    });
    expect(dialog).toHaveTextContent("Anything you do there runs as you");
    fireEvent.change(within(dialog).getByLabelText("Why are you opening it?"), {
      target: { value: "Checking a reported booking" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Open dashboard" }),
    );
    await waitFor(() =>
      expect(mockLoadPage).toHaveBeenCalledWith("/dashboard/expert/ep-1/home"),
    );
    const sent = requests.find((r) => r.url.endsWith("/view-dashboard"));
    expect(sent?.url).toBe("/api/admin/users/u-1/view-dashboard");
    expect(JSON.parse(String(sent?.init?.body))).toEqual({
      facet: "expert",
      reason: "Checking a reported booking",
    });
  });

  it("opens the reason box for an operator sent here, and carries the page they asked for", async () => {
    const asked = "/dashboard/learner/lp-1/payments";
    global.fetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(input), init });
        return { ok: true, json: async () => ({ href: asked }) };
      },
    ) as unknown as typeof fetch;
    renderPage(
      expert(),
      "STAFF",
      `viewDashboard=learner&returnTo=${encodeURIComponent(asked)}`,
    );

    const dialog = await screen.findByRole("dialog", {
      name: "Open Priya Anderson's dashboard?",
    });
    fireEvent.change(within(dialog).getByLabelText("Why are you opening it?"), {
      target: { value: "Checking a reported charge" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Open dashboard" }),
    );
    await waitFor(() => expect(mockLoadPage).toHaveBeenCalledWith(asked));

    const sent = requests.find((r) => r.url.endsWith("/view-dashboard"));
    const body: unknown = JSON.parse(String(sent?.init?.body));
    expect(body).toEqual({
      facet: "learner",
      reason: "Checking a reported charge",
      returnTo: asked,
    });
    // The door parses exactly what the box sends.
    expect(
      z
        .strictObject({ ...viewDashboardShape, reason: opsReasonSchema })
        .parse(body),
    ).toEqual(body);
  });

  it("opens no reason box for a side the person does not have", () => {
    renderPage(person(), "STAFF", "viewDashboard=expert");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("gives staff the dashboards and Trace, and no error lookup", () => {
    renderPage(expert(), "STAFF");
    openMenu();
    expect(menuItems()).toEqual([
      "View expert dashboard",
      "View learner dashboard",
      "Open in Trace",
    ]);
  });
});

describe("errors for this user", () => {
  it("is read only when an admin opens it", async () => {
    renderPage(person());
    expect(sectionRequests()).toEqual([]);
    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Errors for this user" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Errors for this user",
    });
    expect(
      await within(dialog).findAllByText("WEB-5Y · TypeError in checkout"),
    ).not.toHaveLength(0);
    expect(sectionRequests()).toEqual(["/api/admin/users/u-1/sections/errors"]);
  });

  it("is nowhere on the page for staff, on any tab", async () => {
    for (const tab of [
      "",
      "tab=bookings",
      "tab=payments",
      "tab=cases",
      "tab=reports",
      "tab=expert",
    ]) {
      const view = renderPage(expert(), "STAFF", tab);
      await waitFor(() =>
        expect(screen.queryByText("Loading…")).not.toBeInTheDocument(),
      );
      expect(screen.queryByText(/error/i)).toBeNull();
      view.unmount();
    }
    expect(sectionRequests().join(" ")).not.toContain("errors");
  });
});

describe("tabs", () => {
  const tabNames = () =>
    screen.getAllByRole("tab").map((tab) => tab.textContent);

  it("shows the Expert tab only for an account with an expert profile", () => {
    const first = renderPage(expert());
    expect(tabNames()).toEqual([
      "Overview",
      "Bookings",
      "Payments",
      "Cases",
      "Reports",
      "Expert",
    ]);
    first.unmount();

    // Without the profile there is no Expert tab.
    renderPage(person());
    expect(tabNames()).toEqual([
      "Overview",
      "Bookings",
      "Payments",
      "Cases",
      "Reports",
    ]);
  });

  it("opens the tab the URL names, and the Overview for one the person does not have", async () => {
    const first = renderPage(person(), "ADMIN", "tab=cases");
    expect(screen.getByRole("tab", { name: "Cases" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await (await ready()).findByText("FAM-2026-000123 · Refund not received");
    first.unmount();

    renderPage(person(), "ADMIN", "tab=expert");
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(sectionRequests().join(" ")).not.toContain("expert");
  });

  it("writes the picked tab to the URL, and takes it out again for the Overview", () => {
    const replace = vi.spyOn(window.history, "replaceState");
    const first = renderPage(expert());
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Payments" }), {
      button: 0,
    });
    expect(replace).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/users/u-1?tab=payments",
    );
    first.unmount();

    renderPage(expert(), "ADMIN", "tab=payments");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Overview" }), {
      button: 0,
    });
    expect(replace).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/users/u-1",
    );
    replace.mockRestore();
  });

  it("the Overview arrives with the page: it reads no section", () => {
    renderPage(expert());
    expect(sectionRequests()).toEqual([]);
  });
});

describe("the Overview", () => {
  it("links its counts and the last payment to where they open", () => {
    renderPage(person());
    expect(hrefOf("2")).toBe(
      "/dashboard/admin/support?view=all&q=priya%40example.test",
    );
    expect(hrefOf("3")).toBe(
      "/dashboard/admin/appointments?tab=upcoming&q=priya%40example.test",
    );
    expect(hrefOf("₹1,200.00")).toBe("/dashboard/admin/payments/pay-row-9");
  });
});

describe("See all", () => {
  it.each([
    [
      "bookings",
      "See all in Appointments",
      "/dashboard/admin/appointments?tab=all&q=priya%40example.test",
    ],
    [
      "payments",
      "See all in Payments",
      "/dashboard/admin/money/payments?q=priya%40example.test",
    ],
    [
      "cases",
      "See all in Support",
      "/dashboard/admin/support?view=all&q=priya%40example.test",
    ],
    [
      "reports",
      "See all in Moderation",
      "/dashboard/admin/moderation?q=Priya+Anderson",
    ],
  ])("the %s tab links to its full list", async (tab, label, href) => {
    renderPage(person(), "ADMIN", `tab=${tab}`);
    await waitFor(() =>
      expect(sectionRequests()).toEqual([
        `/api/admin/users/u-1/sections/${tab}`,
      ]),
    );
    expect(hrefOf(label)).toBe(href);
  });
});

describe("the Bookings tab", () => {
  it("shows the title, the session time in India, the status and the amount, and links to the booking and its trace", async () => {
    renderPage(person(), "ADMIN", "tab=bookings");
    const title = await (
      await ready()
    ).findByRole("link", { name: /Career sprint/ });
    expect(title).toHaveAttribute(
      "href",
      "/dashboard/admin/appointments/appt-1",
    );
    expect(title).toHaveTextContent("Mentorship, as learner");
    const row = within(title.closest("tr") as HTMLElement);
    expect(row.getByText(/24 Dec 2026/)).toHaveTextContent("5:00");
    expect(row.getByText("Confirmed")).toBeInTheDocument();
    expect(row.getByText("₹1,500.00")).toBeInTheDocument();
    expect(row.getByRole("link", { name: "Open in Trace" })).toHaveAttribute(
      "href",
      "/dashboard/admin/trace?kind=appointment&id=appt-1",
    );
    expect(
      table()
        .getAllByRole("columnheader")
        .map((th) => th.textContent)
        .filter(Boolean),
    ).toEqual(["Booking", "First session", "Status", "Amount"]);
  });
});

describe("the Reports tab", () => {
  it("suspends through the shared dialog with the length the admin picks", async () => {
    renderPage(person(), "ADMIN", "tab=reports");
    const row = within(
      (await (await ready()).findByText("Message · Harassment")).closest(
        "tr",
      ) as HTMLElement,
    );
    expect(screen.queryByText(/7 days/)).toBeNull();
    fireEvent.click(row.getByRole("button", { name: "Suspend or ban" }));

    const dialog = await screen.findByRole("dialog", {
      name: "Suspend or ban Priya Anderson",
    });
    fireEvent.click(within(dialog).getByRole("radio", { name: /^Suspend/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "30 days" }));
    fireEvent.change(within(dialog).getByLabelText("Reason"), {
      target: { value: "Repeated harassment in chat" },
    });
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), {
      target: { value: "CANCEL" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Suspend account" }),
    );

    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    const sent = requests.find((r) => r.url.endsWith("/action"));
    expect(sent?.url).toBe("/api/staff/moderation/reports/rep-1/action");
    expect(JSON.parse(String(sent?.init?.body))).toEqual({
      actionType: "USER_SUSPENDED",
      notes: "Repeated harassment in chat",
      reason: "Repeated harassment in chat",
      suspensionDays: 30,
      confirm: "CANCEL",
    });
  });

  it("a suspension with an old sign-in asks to sign in once, then sends the same typed suspension again", async () => {
    renderPage(person(), "ADMIN", "tab=reports");
    const row = within(
      (await (await ready()).findByText("Message · Harassment")).closest(
        "tr",
      ) as HTMLElement,
    );
    const { signIn, writes } = refuseNextWriteAsStale();
    fireEvent.click(row.getByRole("button", { name: "Suspend or ban" }));
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.click(dialog.getByRole("radio", { name: /^Suspend/ }));
    fireEvent.change(dialog.getByLabelText("Reason"), {
      target: { value: "Repeated harassment in chat" },
    });
    fireEvent.change(dialog.getByLabelText(/to confirm/), {
      target: { value: "CANCEL" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Suspend account" }));

    await waitFor(() => expect(writes).toHaveLength(2));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(writes[0]).toMatchObject({
      actionType: "USER_SUSPENDED",
      confirm: "CANCEL",
    });
    expect(writes[1]).toEqual(writes[0]);
    await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
  });

  it("gives staff the rows, linked to the report, with no account action", async () => {
    renderPage(person(), "STAFF", "tab=reports");
    const link = await (
      await ready()
    ).findByRole("link", {
      name: "Message · Harassment",
    });
    expect(link).toHaveAttribute(
      "href",
      "/dashboard/staff/moderation/reports/rep-1",
    );
    expect(screen.queryByRole("button", { name: "Suspend or ban" })).toBeNull();
  });
});

describe("the Expert tab", () => {
  it("shows earnings, payouts, verification, strikes and collaborations, each linked", async () => {
    renderPage(expert(), "ADMIN", "tab=expert");
    expect(await screen.findByText("₹1,234.00")).toBeInTheDocument();
    expect(sectionRequests()).toEqual(["/api/admin/users/u-1/sections/expert"]);

    expect(hrefOf("Open earnings")).toBe(
      "/dashboard/admin/money/payouts?tab=earnings&expertProfileId=ep-1",
    );
    const payout = screen.getAllByRole("link", { name: "₹50,000.00" })[0];
    expect(payout).toHaveAttribute(
      "href",
      "/dashboard/admin/money/payouts?status=all&q=po-1",
    );
    // The application's row opens the application.
    const application = screen
      .getAllByRole("link")
      .find((a) => a.getAttribute("href")?.includes("/verification/"));
    expect(application).toHaveAttribute(
      "href",
      "/dashboard/admin/verification/ver-1",
    );
    expect(
      screen.getByText("3 strikes in the last 90 days, needs review"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Cancelled a confirmed booking · Systems/),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Co-host").length).toBeGreaterThan(0);
    expect(screen.getAllByText("On the team").length).toBeGreaterThan(0);
  });

  it("keeps the earnings link from staff, who cannot open that tab of Payouts", async () => {
    renderPage(expert(), "STAFF", "tab=expert");
    await screen.findByText("₹1,234.00");
    expect(screen.queryByRole("link", { name: "Open earnings" })).toBeNull();
    expect(
      screen.getAllByRole("link", { name: "₹50,000.00" })[0],
    ).toHaveAttribute(
      "href",
      "/dashboard/staff/money/payouts?status=all&q=po-1",
    );
  });
});
