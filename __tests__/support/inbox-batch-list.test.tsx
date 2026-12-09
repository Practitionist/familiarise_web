/**
 * Ticking cases in the inbox and assigning them sends one request for all of
 * them, and the list says how many changed and why each other one did not.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CaseList } from "@/components/dashboard/backoffice/support/CaseList";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/staff/support",
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => new URLSearchParams("view=unassigned"),
}));
jest.mock(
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
const mockFetch = jest.fn();
const batchCalls = () =>
  mockFetch.mock.calls.filter(([url]) => String(url).endsWith("/batch"));

function renderList(activeKey: string | null = null) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <CaseList
        activeKey={activeKey}
        filtered={false}
        onClearFilters={jest.fn()}
        onFocusSearch={jest.fn()}
      />
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
  // The batch bar's dialogs pick sheet or modal by viewport.
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  jest.clearAllMocks();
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

  const notice = await screen.findByRole("status");
  expect(notice).toHaveTextContent("2 assigned, 1 could not be:");
  expect(notice).toHaveTextContent(
    "FAM-2026-000002: A different eligible reviewer must handle this appeal.",
  );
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
