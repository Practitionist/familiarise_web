/**
 * The Incidents tab of System health: an Open / Resolved filter kept in the
 * URL, and each remedy that gave up linked to its payment and its trace.
 */
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import * as React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listeners = vi.hoisted(() => new Set<() => void>());
const urlStore = vi.hoisted(() => ({
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  snapshot: () => window.location.search,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/system-jobs",
  useSearchParams: () => {
    const search = React.useSyncExternalStore(
      urlStore.subscribe,
      urlStore.snapshot,
    );
    return React.useMemo(() => new URLSearchParams(search), [search]);
  },
}));
vi.mock("@/lib/navigation/history", () => ({
  replaceUrl: (target: string) => {
    window.history.replaceState(null, "", target);
    listeners.forEach((listener) => listener());
  },
}));
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { IncidentsTab } from "@/components/dashboard/backoffice/system-health/IncidentsTab";
import { can, type BackofficeCapability } from "@/lib/backoffice/capability";

const INCIDENT = {
  id: "inc-1",
  startsAt: "2026-12-01T10:00:00.000Z",
  endsAt: "2026-12-01T11:00:00.000Z",
  reason: "Video provider outage",
  declaredBy: "Asha",
  createdAt: "2026-12-01T12:00:00.000Z",
  enumeratedAt: "2026-12-01T12:05:00.000Z",
  reportedAt: null,
  settledAt: null,
  remedies: { due: 1, done: 4, rebooked: 0, failed: 12 },
  failedRemedies: [
    {
      id: "rem-1",
      kind: "REFUND_NOW",
      paymentId: "pay-1",
      error: "gateway refused the refund",
    },
    { id: "rem-2", kind: "TRIAL_REOFFER", paymentId: null, error: "" },
  ],
};

function serve(incidents: unknown[]) {
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      json: async () => ({
        incidents,
        total: incidents.length,
        page: 1,
        pageSize: 20,
        suggestions: [],
      }),
    };
  }) as unknown as typeof fetch;
}

const requested = () =>
  (global.fetch as Mock).mock.calls.map(([url]) => String(url));

const ADMIN_CAP: BackofficeCapability = {
  tree: "admin",
  basePath: "/dashboard/admin",
  role: "ADMIN",
  audience: "ADMIN",
};

function renderTab(canDeclare = true, cap = ADMIN_CAP) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BackofficeCapabilityProvider value={cap} viewerId="op-1">
        <IncidentsTab canDeclare={canDeclare} />
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.history.replaceState(
    null,
    "",
    "/dashboard/admin/system-jobs?tab=incidents",
  );
});
afterEach(cleanup);

it("links each remedy that gave up to its payment and its trace, and says how many more there are", async () => {
  serve([INCIDENT]);
  renderTab();
  const table = within(await screen.findByRole("table"));
  const failed = table.getByText("Refund failed").closest("li");
  if (!failed) throw new Error("no failed remedy row");
  expect(failed.textContent).toContain("gateway refused the refund");
  expect(
    within(failed).getByRole("link", { name: "Payment" }).getAttribute("href"),
  ).toBe("/dashboard/admin/payments/pay-1");
  expect(
    within(failed).getByRole("link", { name: "Trace" }).getAttribute("href"),
  ).toBe("/dashboard/admin/trace?kind=payment&id=pay-1");
  // A remedy with no payment has nothing to link.
  const reoffer = table.getByText("New trial failed").closest("li");
  expect(reoffer && within(reoffer).queryByRole("link")).toBeNull();
  expect(table.getByText("Showing the oldest 2 of 12.")).toBeTruthy();
  expect(table.getByText(/12 need a person/)).toBeTruthy();
  // The tab has no page title of its own, and no stored marker reaches the page.
  expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  expect(document.body.textContent).not.toMatch(/dead-letter|sweep/i);
});

it("filters to open or resolved incidents through the URL, and asks the route for that state", async () => {
  serve([INCIDENT]);
  renderTab();
  await screen.findByRole("table");
  expect(requested()).toEqual(["/api/admin/incidents?page=1"]);

  fireEvent.click(screen.getByRole("button", { name: "State: All" }));
  fireEvent.click(await screen.findByRole("button", { name: "Resolved" }));
  await waitFor(() =>
    expect(requested()).toContain("/api/admin/incidents?page=1&state=resolved"),
  );
  expect(window.location.search).toBe("?tab=incidents&state=resolved");
});

it("opens on the state the URL names", async () => {
  window.history.replaceState(
    null,
    "",
    "/dashboard/admin/system-jobs?tab=incidents&state=open",
  );
  serve([]);
  renderTab();
  expect(await screen.findByText("No open incidents")).toBeTruthy();
  expect(requested()).toEqual(["/api/admin/incidents?page=1&state=open"]);
});

it("offers Settle now on an open incident, and on a settled one with a remedy that gave up, only to a viewer who may declare", async () => {
  serve([
    INCIDENT,
    {
      ...INCIDENT,
      id: "inc-2",
      settledAt: INCIDENT.endsAt,
      remedies: { ...INCIDENT.remedies, due: 0, failed: 0 },
      failedRemedies: [],
    },
    { ...INCIDENT, id: "inc-3", settledAt: INCIDENT.endsAt },
  ]);
  renderTab();
  const table = within(await screen.findByRole("table"));
  expect(table.getAllByRole("button", { name: "Settle now" })).toHaveLength(2);
  cleanup();
  serve([INCIDENT]);
  renderTab(false);
  const readOnly = within(await screen.findByRole("table"));
  expect(readOnly.queryByRole("button", { name: "Settle now" })).toBeNull();
  expect(screen.queryByText("Declare an incident")).toBeNull();
});

it("shows the staff tree the remedy counts and not which remedy gave up, whatever the body holds", async () => {
  const cap: BackofficeCapability = {
    tree: "staff",
    basePath: "/dashboard/staff",
    role: "ADMIN",
    audience: "STAFF",
  };
  serve([INCIDENT]);
  renderTab(can(cap, "incidents.declare"), cap);
  const table = within(await screen.findByRole("table"));
  expect(table.getByText(/12 need a person/)).toBeTruthy();
  expect(table.getByText("Video provider outage")).toBeTruthy();
  expect(table.queryByText("Refund failed")).toBeNull();
  expect(table.queryByText(/gateway refused/)).toBeNull();
  expect(table.queryByRole("link")).toBeNull();
  expect(table.queryByRole("button", { name: "Settle now" })).toBeNull();
});

it("settles only after REFUND is typed, says what cannot be undone, and sends the word", async () => {
  serve([INCIDENT]);
  renderTab();
  const table = within(await screen.findByRole("table"));
  fireEvent.click(table.getByRole("button", { name: "Settle now" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByRole("note").textContent).toMatch(/cannot be undone/);
  fireEvent.change(dialog.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "The outage window is confirmed" },
  });
  const settle = dialog.getByRole("button", { name: "Settle" });
  expect(settle).toBeDisabled();
  fireEvent.change(dialog.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(settle);
  await waitFor(() =>
    expect(requested()).toContain(`/api/admin/incidents/${INCIDENT.id}/settle`),
  );
  const [, init] = (global.fetch as Mock).mock.calls.find(([url]) =>
    String(url).endsWith("/settle"),
  ) as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toEqual({
    reason: "The outage window is confirmed",
    confirm: "REFUND",
  });
});

it("declares only after REFUND is typed: the settle job refunds the window unasked", async () => {
  serve([]);
  renderTab();
  fireEvent.change(await screen.findByLabelText("Started (IST)"), {
    target: { value: "2026-12-20T10:00" },
  });
  fireEvent.change(screen.getByLabelText("Ended (IST)"), {
    target: { value: "2026-12-20T11:00" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Declare" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByRole("note").textContent).toMatch(
    /voided .* refunds included.* cannot be undone/,
  );
  fireEvent.change(dialog.getByLabelText("Reason (kept in the activity log)"), {
    target: { value: "Calls failed for everyone" },
  });
  const confirm = dialog.getByRole("button", { name: "Declare" });
  expect(confirm).toBeDisabled();
  fireEvent.change(dialog.getByLabelText(/to confirm/), {
    target: { value: "REFUND" },
  });
  fireEvent.click(confirm);
  const post = () =>
    (global.fetch as Mock).mock.calls.find(
      ([url, init]) => url === "/api/admin/incidents" && init?.method,
    ) as [string, RequestInit];
  await waitFor(() => expect(post()).toBeDefined());
  expect(JSON.parse(String(post()[1].body))).toEqual({
    startsAt: "2026-12-20T04:30:00.000Z",
    endsAt: "2026-12-20T05:30:00.000Z",
    reason: "Calls failed for everyone",
    confirm: "REFUND",
  });
});
