/**
 * @vitest-environment jsdom
 */

/**
 * The Users list: search, the three filters and the page live in the URL; a
 * row names the person's roles, account status and verification in words and
 * opens User 360; the row menu opens a case for a viewer who may.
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

const mockPush = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => new URLSearchParams());
let mockCanOpenCase = vi.hoisted(() => true);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/dashboard/admin/users",
  useSearchParams: () => mockSearch,
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: (surface: string) =>
        surface === "tickets.manage" ? mockCanOpenCase : true,
    }),
  }),
);
const mockToast = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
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

import { OperatorUsersPage } from "../../components/dashboard/shared/OperatorUsersPage";
import { userRoleLabel } from "../../lib/labels/personal-dashboard";

// jsdom has no media queries; the shortcuts sheet reads one.
beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

const user = vi.hoisted(
  () =>
    (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      name: "Priya Anderson",
      email: `${id}@example.test`,
      image: null,
      role: "USER",
      expertProfileId: null,
      learnerProfileId: `lp-${id}`,
      status: { state: "ACTIVE", until: null },
      verification: null,
      lastActiveAt: "2026-12-09T10:00:00.000Z",
      createdAt: "2026-03-03T04:00:00.000Z",
      ...overrides,
    }),
);

const originalFetch = global.fetch;
let requests: string[] = [];
function serve(users: unknown[], total = users.length) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return {
      ok: true,
      json: async () => ({ users, total, page: 1, totalPages: 1 }),
    };
  }) as unknown as typeof fetch;
}

function renderPage() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <OperatorUsersPage />
    </QueryClientProvider>,
  );
}
const table = () => within(screen.getByRole("table"));
/** The table once its first rows are in; a list still loading has none. */
const ready = async () => within(await screen.findByRole("table"));
const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
function rowOf(email: string) {
  const row = table().getByText(email).closest("tr");
  if (!row) throw new Error(`No row for ${email}`);
  return within(row);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSearch = new URLSearchParams();
  mockCanOpenCase = true;
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("what it asks for", () => {
  it("asks for the first page with no filter by default", async () => {
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({ page: "1" });
    expect(
      await screen.findByText("Nobody has signed up yet"),
    ).toBeInTheDocument();
  });

  it("sends the search, role, status, verified and page the URL holds", async () => {
    mockSearch = new URLSearchParams(
      "q=priya&role=EXPERT&status=BANNED&verified=yes&page=2",
    );
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      page: "2",
      search: "priya",
      persona: "EXPERT",
      status: "BANNED",
      verified: "yes",
    });
  });

  it("sends Staff and Admin as the stored role, and drops values it does not know", async () => {
    mockSearch = new URLSearchParams("role=STAFF&status=GONE&verified=maybe");
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({ page: "1", role: "STAFF" });
  });

  it("offers the organisation operator role under the Roles column's label, and sends the stored role", async () => {
    mockSearch = new URLSearchParams("role=ORG_OPERATOR");
    serve([]);
    renderPage();
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({ page: "1", role: "ORG_OPERATOR" });
    await screen.findByText("Nothing matches these filters");
    expect(screen.getAllByRole("combobox")[0].textContent).toBe(
      userRoleLabel("ORG_OPERATOR"),
    );
  });

  it("shows each filter's value from the URL, and Clear takes them all out of it", async () => {
    mockSearch = new URLSearchParams(
      "q=priya&role=EXPERT&status=SUSPENDED&verified=no",
    );
    serve([]);
    renderPage();
    await screen.findByText("Nothing matches these filters");
    expect(
      screen.getAllByRole("combobox").map((select) => select.textContent),
    ).toEqual(["Expert", "Suspended", "Experts not verified"]);
    expect(screen.getByLabelText("Search users")).toHaveValue("priya");

    const replace = vi.spyOn(window.history, "replaceState");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(replace).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/users",
    );
    replace.mockRestore();
  });
});

describe("what it shows", () => {
  it("is titled Users with nothing under the title", async () => {
    serve([user("u-1")]);
    const { container } = renderPage();
    await (await ready()).findByText("u-1@example.test");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      /^Users$/,
    );
    expect(container.querySelector("header p")).toBeNull();
  });

  it("has the person, email, roles, status, verified, last active and joined columns", async () => {
    serve([user("u-1")]);
    renderPage();
    await (await ready()).findByText("u-1@example.test");
    expect(
      table()
        .getAllByRole("columnheader")
        .map((th) => th.textContent)
        .filter(Boolean),
    ).toEqual([
      "Person",
      "Email",
      "Roles",
      "Status",
      "Verified",
      "Last active",
      "Joined",
    ]);
  });

  it("names roles from the profiles the account holds, and the status and verification in words", async () => {
    serve([
      user("both", {
        role: "USER",
        expertProfileId: "ep-1",
        verification: "VERIFIED",
        status: { state: "SUSPENDED", until: "2026-12-20T18:30:00.000Z" },
      }),
      user("staff", {
        role: "STAFF",
        learnerProfileId: null,
        status: { state: "ERASURE_PENDING", until: null },
        lastActiveAt: null,
      }),
      user("new-expert", {
        role: "USER",
        expertProfileId: "ep-2",
        learnerProfileId: null,
        verification: "PENDING_VERIFICATION",
        status: { state: "BANNED", until: null },
      }),
    ]);
    renderPage();
    await (await ready()).findByText("both@example.test");

    const both = rowOf("both@example.test");
    expect(both.getByText("Expert, Learner")).toBeInTheDocument();
    expect(both.getByText(/^Suspended until 21 Dec 2026$/)).toBeInTheDocument();
    expect(both.getByText("Verified")).toBeInTheDocument();

    const staff = rowOf("staff@example.test");
    expect(staff.getByText("Staff")).toBeInTheDocument();
    expect(staff.getByText("Erasure pending")).toBeInTheDocument();
    // Verified is for experts; a person with no stored session has no last-active time.
    expect(staff.getAllByText("—").length).toBeGreaterThanOrEqual(2);

    const expert = rowOf("new-expert@example.test");
    expect(expert.getByText("Expert")).toBeInTheDocument();
    expect(expert.getByText("Banned")).toBeInTheDocument();
    expect(expert.getByText("Not verified")).toBeInTheDocument();
    expect(table().queryByText(/CONSULTANT|LEARNER|STAFF/)).toBeNull();
  });

  it("opens User 360 from the row, and copies the email without following the row", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    serve([user("u-1")]);
    renderPage();
    await (await ready()).findByText("u-1@example.test");

    const row = rowOf("u-1@example.test");
    expect(row.getByRole("link", { name: /Priya Anderson/ })).toHaveAttribute(
      "href",
      "/dashboard/admin/users/u-1",
    );
    const copy = row.getByRole("button", { name: "Copy email" });
    expect(copy.closest("a")).toBeNull();
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("u-1@example.test");
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("moves through the rows with j and k and opens one with Enter", async () => {
    serve([user("u-1"), user("u-2")]);
    renderPage();
    await (await ready()).findByText("u-1@example.test");
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "Enter" });
    expect(mockPush).toHaveBeenCalledWith("/dashboard/admin/users/u-2");
  });
});

describe("the row menu", () => {
  // Radix opens its trigger on Enter, the keyboard path the menu must support.
  const openRowMenu = () =>
    fireEvent.keyDown(
      rowOf("u-1@example.test").getByRole("button", {
        name: "Actions for Priya Anderson",
      }),
      { key: "Enter" },
    );
  const items = () =>
    screen.getAllByRole("menuitem").map((item) => item.textContent);

  async function arrange() {
    serve([user("u-1")]);
    renderPage();
    await (await ready()).findByText("u-1@example.test");
  }

  it("opens a case with the person filled in, and copies the id", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    await arrange();

    openRowMenu();
    expect(items()).toEqual(["Open case", "Copy id"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy id" }));
    expect(writeText).toHaveBeenCalledWith("u-1");
    // Neither the menu nor its items follow the row.
    expect(mockPush).not.toHaveBeenCalled();

    openRowMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open case" }));
    expect(
      await screen.findByRole("dialog", { name: "Compose a case" }),
    ).toHaveTextContent("u-1 u-1@example.test");
  });

  it("has no Open case for a viewer who may not open one", async () => {
    mockCanOpenCase = false;
    await arrange();
    openRowMenu();
    expect(items()).toEqual(["Copy id"]);
  });
});
