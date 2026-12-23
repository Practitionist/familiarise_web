/**
 * @vitest-environment jsdom
 */

/**
 * The Audit log page: its filters and page live in the URL, the action and
 * record-kind filters are selects over the values the log holds, the operator
 * filter is a picker for an admin only, and one click lists refunds by staff.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const PAGE = "/dashboard/admin/money/audit";
let mockRole: "ADMIN" | "STAFF" = vi.hoisted(() => "ADMIN");

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/dashboard/admin/money/audit",
  // The page reads the address the test set, as the App Router would hand it over.
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      role: mockRole,
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock(
  "../../components/ui/select",
  async () =>
    await vi.importActual<typeof import("../fixtures/native-select.vt")>(
      "../fixtures/native-select.vt",
    ),
);

import { AuditTab } from "../../components/dashboard/backoffice/money/AuditTab";
import type { OpsLogFilters } from "../../schemas/ops-log";

const OPTIONS = {
  actions: ["payout.approve", "refund.issue", "support.refund.review"],
  targetKinds: ["ConsultantPayout", "Payment"],
};
const OPERATORS = [
  { id: "admin-1", name: "Chitra" },
  { id: "staff-1", name: "Asha" },
];

const logRow = {
  id: "log-1",
  createdAt: "2026-12-09T04:00:00.000Z",
  actorUserId: "staff-1",
  actorName: "Asha",
  actorRole: "STAFF",
  surface: "supportRefunds.executeBounded",
  action: "support.refund.review",
  targetKind: "Payment",
  targetId: "payment-1",
  target: null,
  reason: "Session not delivered",
  before: null,
  after: { movedPaise: 120_000 },
};

const pageOf = (rows: unknown[], total = rows.length) => ({
  rows,
  total,
  page: 1,
  pageSize: 50,
  fetchedAt: new Date().toISOString(),
});

let requests: string[] = [];
function serve(body: unknown = pageOf([])) {
  requests = [];
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return {
      ok: true,
      status: 200,
      json: async () => body,
      headers: { get: () => null },
      blob: async () => new Blob(["csv"]),
    };
  }) as unknown as typeof fetch;
}

function renderPage(
  search = "",
  props: { initialFilters?: OpsLogFilters; initial?: unknown } = {},
) {
  window.history.replaceState(null, "", `${PAGE}${search}`);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AuditTab
        initial={pageOf([]) as never}
        initialFilters={props.initialFilters}
        options={OPTIONS}
        operators={mockRole === "ADMIN" ? OPERATORS : []}
      />
    </QueryClientProvider>,
  );
}

const paramsOf = (url: string) =>
  Object.fromEntries(new URL(url, "http://test").searchParams);
const optionsOf = (label: string) =>
  within(screen.getByLabelText(label))
    .getAllByRole("option")
    .map((o) => o.textContent);

const originalFetch = global.fetch;
beforeEach(() => {
  mockRole = "ADMIN";
  serve();
});
afterEach(() => {
  global.fetch = originalFetch;
});

describe("filters", () => {
  it("offers the actions and record kinds the log holds as selects, not text boxes", () => {
    renderPage();
    expect(optionsOf("Action")).toEqual(["All actions", ...OPTIONS.actions]);
    expect(optionsOf("Record kind")).toEqual([
      "All record kinds",
      ...OPTIONS.targetKinds,
    ]);
    expect(screen.getByLabelText("Action").tagName).toBe("SELECT");
    expect(screen.queryByPlaceholderText("Action")).toBeNull();
    expect(screen.queryByPlaceholderText("Target kind")).toBeNull();
    expect(screen.queryByPlaceholderText("Actor user id")).toBeNull();
    expect(screen.queryByPlaceholderText("Surface")).toBeNull();
  });

  it("lets an admin pick the operator by name", () => {
    renderPage();
    expect(optionsOf("Operator")).toEqual(["All operators", "Chitra", "Asha"]);
    fireEvent.change(screen.getByLabelText("Operator"), {
      target: { value: "staff-1" },
    });
    expect(window.location.search).toBe("?actorUserId=staff-1");
  });

  it("shows a staff member no operator picker, and says the rows are their own", () => {
    mockRole = "STAFF";
    renderPage();
    expect(screen.queryByLabelText("Operator")).toBeNull();
    expect(
      screen.getByText("You see the actions you took yourself."),
    ).toBeTruthy();
  });

  it("writes a picked action to the address, and All removes it", () => {
    renderPage();
    fireEvent.change(screen.getByLabelText("Action"), {
      target: { value: "refund.issue" },
    });
    expect(window.location.search).toBe("?action=refund.issue");
    fireEvent.change(screen.getByLabelText("Action"), {
      target: { value: "all" },
    });
    expect(window.location.search).toBe("");
  });

  it("keeps a day range in the address as since and until", () => {
    renderPage();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "2026-12-01" },
    });
    fireEvent.change(screen.getByLabelText("To"), {
      target: { value: "2026-12-09" },
    });
    expect(window.location.search).toBe("?since=2026-12-01&until=2026-12-09");
  });

  it("sends every filter and the page the address holds", async () => {
    renderPage(
      "?actorUserId=staff-1&action=refund.issue&targetKind=Payment&targetId=payment-1&since=2026-12-01&until=2026-12-09&page=2",
    );
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(requests[0].startsWith("/api/admin/ops-actions?")).toBe(true);
    expect(paramsOf(requests[0])).toEqual({
      actorUserId: "staff-1",
      action: "refund.issue",
      targetKind: "Payment",
      targetId: "payment-1",
      since: "2026-12-01",
      until: "2026-12-09",
      page: "2",
    });
    expect(screen.getByLabelText("From")).toHaveValue("2026-12-01");
    expect(screen.getByLabelText("To")).toHaveValue("2026-12-09");
    expect(screen.getByLabelText("Action")).toHaveValue("refund.issue");
  });

  it("drops a malformed day from the address rather than sending it", async () => {
    renderPage("?since=2026-13-40&action=refund.issue");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      action: "refund.issue",
      page: "1",
    });
  });

  it("uses the server's page for the filters it was read with, without a second read", () => {
    renderPage("?action=refund.issue", {
      initialFilters: { action: "refund.issue" },
    });
    expect(requests).toHaveLength(0);
  });

  it("still offers an action the address names that the log's options lack", () => {
    renderPage("?action=old.action", {
      initialFilters: { action: "old.action" },
    });
    expect(optionsOf("Action")).toContain("old.action");
    expect(screen.getByLabelText("Action")).toHaveValue("old.action");
  });
});

describe("Refunds by staff", () => {
  it("sets the preset in one click, and a second click removes it", () => {
    renderPage();
    const preset = screen.getByRole("button", { name: "Refunds by staff" });
    expect(preset.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(preset);
    expect(window.location.search).toBe("?preset=staff-refunds");
  });

  it("reads the list with the preset and heads the page with how many it found", async () => {
    serve(pageOf([logRow], 12));
    renderPage("?preset=staff-refunds&since=2026-12-01");
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));
    expect(paramsOf(requests[0])).toEqual({
      preset: "staff-refunds",
      since: "2026-12-01",
      page: "1",
    });
    expect(await screen.findByText("12 refund actions by staff")).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Refunds by staff" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    const table = within(screen.getByRole("table"));
    expect(table.getByText("Asha (Staff)")).toBeTruthy();
    expect(table.getByText("Session not delivered")).toBeTruthy();
  });

  it("shows no such heading without the preset", async () => {
    serve(pageOf([logRow], 12));
    renderPage("?since=2026-12-01");
    await screen.findAllByText("Session not delivered");
    expect(screen.queryByText(/refund actions? by/)).toBeNull();
  });
});

describe("export", () => {
  it("exports the filters the list sends, without its page", async () => {
    serve(pageOf([logRow]));
    renderPage("?preset=staff-refunds&until=2026-12-09&page=3");
    await screen.findAllByText("Session not delivered");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    });
    const exported = requests.find((r) => r.includes("format=csv"));
    expect(paramsOf(exported ?? "")).toEqual({
      preset: "staff-refunds",
      until: "2026-12-09",
      format: "csv",
    });
  });
});
