/**
 * Ticking cases in the inbox and assigning them sends one request for all of
 * them, and the list says how many changed and why each other one did not.
 */
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CaseList } from "@/components/dashboard/backoffice/support/CaseList";

const mockPush = vi.hoisted(() => vi.fn());
let mockSearch = vi.hoisted(() => "view=unassigned");
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/staff/support",
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/staff",
      viewerId: "op-1",
    }),
  }),
);

const ID_A = "0193a1b2-c3d4-7e5f-8a9b-00000000000a";
const ID_B = "0193a1b2-c3d4-7e5f-8a9b-00000000000b";
const ID_C = "0193a1b2-c3d4-7e5f-8a9b-00000000000c";

const row = (id: string, requester: string, subject: string) => ({
  key: `c_${id}`,
  kind: "case",
  scope: "platform",
  requester: { id: `u-${id}`, name: requester },
  subject,
  reference: null,
  topic: "payments",
  status: "OPEN",
  priority: "HIGH",
  channel: "HUMAN",
  sla: {
    ackBreached: false,
    resolutionBreached: false,
    msToAckDue: 2 * 3_600_000,
    msToResolutionDue: 90 * 3_600_000,
  },
  assignee: null,
  lastActivityAt: new Date().toISOString(),
});

const rows = [
  row(ID_A, "Asha Rao", "Charged twice"),
  row(ID_B, "Bilal Khan", "Invoice missing"),
  row(ID_C, "Chitra Iyer", "Cannot sign in"),
];

const originalFetch = global.fetch;
const mockFetch = vi.fn();
const batchCalls = () =>
  mockFetch.mock.calls.filter(([url]) => String(url).endsWith("/batch"));

function renderList(activeKey: string | null = null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={client}>
      <CaseList
        activeKey={activeKey}
        filtered={false}
        onClearFilters={vi.fn()}
        onFocusSearch={vi.fn()}
      />
    </QueryClientProvider>
  );
  const view = render(tree());
  return { rerender: () => view.rerender(tree()) };
}

const caseItem = (name: RegExp) =>
  screen.getByRole("link", { name }).closest("li");
const currentItems = () =>
  screen
    .getAllByRole("listitem")
    .filter((item) => item.getAttribute("aria-current") === "true");
const cursorRegion = () => document.querySelector("[data-cursor-announcement]");
const announced = () => cursorRegion()?.textContent ?? "";

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  // The batch bar's dialogs pick sheet or modal by viewport.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  vi.clearAllMocks();
  mockSearch = "view=unassigned";
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/operators"))
      return { ok: true, json: async () => ({ operators: [] }) };
    if (String(url).endsWith("/batch")) {
      const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
      return {
        ok: true,
        json: async () => ({
          results: ids.map((id) =>
            id === ID_B
              ? {
                  id,
                  reference: "FAM-2026-000002",
                  ok: false,
                  error:
                    "A different eligible reviewer must handle this appeal.",
                }
              : { id, reference: "FAM-2026-000001", ok: true },
          ),
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        rows,
        total: rows.length,
        page: 1,
        pageSize: 25,
        truncated: false,
      }),
    };
  });
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterEach(() => {
  global.fetch = originalFetch;
});

it("assigns the ticked cases in one request and reports the one that was refused", async () => {
  renderList();
  fireEvent.click(
    await screen.findByRole("checkbox", {
      name: "Select all on this page",
    }),
  );
  expect(screen.getByText("3 cases selected")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Assign to me" }));

  // The live region holds the tally as text; the case link and the button sit outside it.
  const notice = await screen.findByRole("status");
  expect(notice).toHaveTextContent("2 assigned, 1 could not be:");
  expect(within(notice).queryByRole("link")).toBeNull();
  expect(within(notice).queryByRole("button")).toBeNull();
  const refused = screen.getByRole("link", { name: "FAM-2026-000002" });
  expect(refused.closest("li")).toHaveTextContent(
    "FAM-2026-000002: A different eligible reviewer must handle this appeal.",
  );
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  expect(batchCalls()).toHaveLength(1);
  expect(JSON.parse(String(batchCalls()[0][1].body))).toEqual({
    ids: [ID_A, ID_B, ID_C],
    action: { type: "assign", assignedToId: "op-1" },
  });
  // Only the refused case stays ticked.
  await waitFor(() =>
    expect(screen.getByText("1 case selected")).toBeInTheDocument(),
  );
  expect(
    screen.getByRole("checkbox", {
      name: "Select the case from Bilal Khan: Invoice missing",
    }),
  ).toBeChecked();
});

it("shows each row's requester, one deadline in words, priority and owner", async () => {
  renderList();
  const link = await screen.findByRole("link", { name: /Asha Rao/ });
  expect(link).toHaveTextContent("Reply in 2h");
  expect(link).toHaveTextContent("Charged twice");
  expect(link).toHaveTextContent("High");
  expect(link).toHaveTextContent("Unassigned");
  expect(link).not.toHaveTextContent("Resolve in");
  expect(link).toHaveAttribute(
    "href",
    `/dashboard/staff/support/c_${ID_A}?view=unassigned`,
  );
});

it("walks the rows with j, opens one with Enter and assigns it with a", async () => {
  renderList();
  await screen.findByRole("link", { name: /Asha Rao/ });
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "a" });
  await waitFor(() => expect(batchCalls()).toHaveLength(1));
  expect(JSON.parse(String(batchCalls()[0][1].body))).toEqual({
    ids: [ID_B],
    action: { type: "assign", assignedToId: "op-1" },
  });
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith(
    `/dashboard/staff/support/c_${ID_B}?view=unassigned`,
  );
});

it("marks the row the cursor is on as current and announces it as text", async () => {
  renderList();
  await screen.findByRole("link", { name: /Asha Rao/ });
  expect(currentItems()).toEqual([]);
  expect(announced()).toBe("");

  // With no current row Enter opens nothing, and the first j goes to the first row.
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: "j" });
  expect(currentItems()).toEqual([caseItem(/Asha Rao/)]);
  expect(announced()).toBe("Case 1 of 3: Asha Rao, Charged twice");

  fireEvent.keyDown(document.body, { key: "j" });
  expect(currentItems()).toEqual([caseItem(/Bilal Khan/)]);
  expect(announced()).toBe("Case 2 of 3: Bilal Khan, Invoice missing");
  expect(cursorRegion()).toHaveAttribute("aria-live", "polite");
  expect(cursorRegion()?.querySelector("a, button, input")).toBeNull();
});

it("puts the cursor back on no row when the page or the filters change", async () => {
  const { rerender } = renderList();
  await screen.findByRole("link", { name: /Asha Rao/ });
  fireEvent.keyDown(document.body, { key: "j" });
  fireEvent.keyDown(document.body, { key: "j" });
  expect(currentItems()).toHaveLength(1);

  mockSearch = "view=unassigned&page=2";
  rerender();
  await waitFor(() => expect(currentItems()).toEqual([]));
  expect(announced()).toBe("");
  // Enter must not open the row the cursor was on before.
  fireEvent.keyDown(document.body, { key: "Enter" });
  expect(mockPush).not.toHaveBeenCalled();

  fireEvent.keyDown(document.body, { key: "j" });
  mockSearch = "view=mine&page=2";
  rerender();
  await waitFor(() => expect(currentItems()).toEqual([]));
});

it("keeps the name and its age together on a line of their own width, with the deadline free to wrap under them", async () => {
  renderList();
  const link = await screen.findByRole("link", { name: /Asha Rao/ });
  const who = link.querySelector("[data-case-who]");
  expect(who).toHaveTextContent("Asha Rao");
  expect(who?.querySelector("time")).not.toBeNull();
  expect(who).not.toHaveTextContent("Reply in 2h");
  // The group may fill the line before the name is cut; its parent wraps the deadline.
  expect(who).toHaveClass("max-w-full", "min-w-0");
  expect(who?.parentElement).toHaveClass("flex-wrap");
  expect(who?.parentElement).toHaveTextContent("Reply in 2h");
});

it("moves from the open case to the next one with j", async () => {
  renderList(`c_${ID_A}`);
  await screen.findByRole("link", { name: /Asha Rao/ });
  fireEvent.keyDown(document.body, { key: "j" });
  expect(mockPush).toHaveBeenCalledWith(
    `/dashboard/staff/support/c_${ID_B}?view=unassigned`,
  );
});

it("opens the shortcuts sheet with ?", async () => {
  renderList();
  await screen.findByRole("link", { name: /Asha Rao/ });
  fireEvent.keyDown(document.body, { key: "?" });
  expect(
    await screen.findByRole("dialog", { name: "Keyboard shortcuts" }),
  ).toHaveTextContent("Assign the case to me");
});
