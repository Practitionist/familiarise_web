/**
 * The Leads tab: a table with a skeleton while it loads, one tab per status
 * with its count, a row that opens its full message in place, and a status
 * select that asks why only when the lead is marked lost.
 */

import * as React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

let mockSearch = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => "/dashboard/admin/organizations",
  useSearchParams: () => mockSearch,
}));
const mockToast = jest.fn();
jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

// A native <select> stands in for Radix Select, which jsdom cannot open.
jest.mock("@/components/ui/select", () => {
  const Ctx = React.createContext<{
    value: string;
    disabled: boolean;
    onChange: (v: string) => void;
  }>({ value: "", disabled: false, onChange: () => {} });
  return {
    Select: ({
      value,
      disabled,
      onValueChange,
      children,
    }: {
      value: string;
      disabled?: boolean;
      onValueChange: (v: string) => void;
      children: React.ReactNode;
    }) => (
      <Ctx.Provider
        value={{ value, disabled: disabled ?? false, onChange: onValueChange }}
      >
        {children}
      </Ctx.Provider>
    ),
    SelectTrigger: ({ children }: { children: React.ReactNode }) => (
      <span data-testid="status-shown">{children}</span>
    ),
    SelectValue: ({ children }: { children?: React.ReactNode }) => (
      <>{children}</>
    ),
    SelectContent: ({ children }: { children: React.ReactNode }) => {
      const { value, disabled, onChange } = React.useContext(Ctx);
      return (
        <select
          aria-label={`Move from ${value}`}
          defaultValue=""
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="" />
          {children}
        </select>
      );
    },
    SelectItem: ({
      value,
      children,
    }: {
      value: string;
      children: React.ReactNode;
    }) => <option value={value}>{children}</option>,
  };
});

import { LeadsTab } from "../../components/dashboard/backoffice/organizations/LeadsTab";
import {
  LEAD_SOURCES,
  LEAD_SOURCE_LABEL,
  leadSourceLabel,
} from "../../lib/labels/backoffice-labels";

const lead = {
  id: "lead_1",
  sourceCategory: "enterprise",
  companyName: "Acme",
  contactName: "Asha Rao",
  contactEmail: "buyer@example.test",
  phone: "+919876543210",
  subject: "Team plan",
  message: "Hello.\n\nWe are forty people and want a pilot in January.",
  status: "NEW",
  // 00:00 UTC is 05:30 in India.
  createdAt: "2026-04-01T00:00:00.000Z",
};
const COUNTS = {
  NEW: 4,
  CONTACTED: 3,
  QUALIFIED: 2,
  CLOSED_WON: 1,
  CLOSED_LOST: 0,
};

const page = (leads: unknown[]) => ({
  leads,
  counts: COUNTS,
  pagination: { page: 1, limit: 25, total: leads.length, totalPages: 1 },
});

type Reply = { ok: boolean; status?: number; json: () => Promise<unknown> };
let fetchMock: jest.Mock;
let patchReply: Reply;
let listed: unknown[];
const originalFetch = global.fetch;

beforeAll(() => {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: true,
    media: query,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  }));
});
beforeEach(() => {
  jest.clearAllMocks();
  listed = [lead];
  patchReply = { ok: true, json: async () => ({ lead }) };
  fetchMock = jest.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "PATCH"
      ? patchReply
      : { ok: true, json: async () => page(listed) },
  );
  global.fetch = fetchMock;
});
afterEach(() => {
  global.fetch = originalFetch;
});

function renderTab(search = "") {
  mockSearch = new URLSearchParams(search);
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <LeadsTab />
    </QueryClientProvider>,
  );
}

const lists = () =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method !== "PATCH")
    .map(([url]) => new URL(String(url), "http://test"));
const patches = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
const sentBody = (): unknown => JSON.parse(String(patches()[0][1].body));
const table = async () => within(await screen.findByRole("table"));
// The list renders as a table and, for narrow screens, as cards; the tests read the table.
const move = async (from: string, to: string) =>
  fireEvent.change((await table()).getByLabelText(`Move from ${from}`), {
    target: { value: to },
  });

describe("loading", () => {
  it("shows a table skeleton, not a spinner, until the first answer", async () => {
    let answer: (reply: Reply) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise<Reply>((resolve) => (answer = resolve)),
    );
    const { container } = renderTab();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.queryByText("Acme")).not.toBeInTheDocument();
    expect(container.querySelector(".animate-spin")).toBeNull();

    answer({ ok: true, json: async () => page([lead]) });
    expect((await table()).getByText("Acme")).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("says the list failed and offers to retry", async () => {
    fetchMock.mockImplementationOnce(async () => ({
      ok: false,
      status: 500,
      json: async () => ({ error: "Failed to load leads" }),
    }));
    renderTab();
    expect(
      await screen.findByRole("button", { name: /retry|try again/i }),
    ).toBeInTheDocument();
  });
});

describe("the table", () => {
  it("has Received, Organisation, Contact, Source and Status", async () => {
    renderTab();
    expect(
      (await table()).getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual(["Received", "Organisation", "Contact", "Source", "Status"]);
  });

  it("shows when the lead arrived in India time with UTC on hover", async () => {
    renderTab();
    const time = (await table()).getByText("1 Apr 2026, 5:30 am IST");
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("title", "1 Apr 2026, 12:00 am UTC");
  });

  it("names the contact with the email to copy, and the source in words", async () => {
    const writeText = jest.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderTab();
    const rows = await table();
    expect(rows.getByText("Asha Rao")).toBeInTheDocument();
    fireEvent.click(rows.getByRole("button", { name: "Copy email" }));
    expect(writeText).toHaveBeenLastCalledWith("buyer@example.test");
    expect(rows.getByText("Enterprise demo")).toBeInTheDocument();
    expect(rows.queryByText("enterprise")).not.toBeInTheDocument();
  });

  it("opens the full message in place, and closes it again", async () => {
    renderTab();
    const rows = await table();
    const toggle = rows.getByRole("button", { name: "Acme" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(rows.queryByText(/want a pilot in January/)).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The whole message, line breaks kept, in the row itself.
    expect(rows.getByText(/want a pilot in January/)).toHaveTextContent(
      "Hello. We are forty people and want a pilot in January.",
    );
    expect(rows.getByRole("link", { name: "Reply by email" })).toHaveAttribute(
      "href",
      "mailto:buyer@example.test",
    );
    expect(rows.getAllByRole("row")).toHaveLength(2);

    fireEvent.click(toggle);
    expect(rows.queryByText(/want a pilot in January/)).not.toBeInTheDocument();
  });

  it("uses no hard-coded zinc or blue classes", async () => {
    const { container } = renderTab();
    fireEvent.click((await table()).getByRole("button", { name: "Acme" }));
    expect(container.innerHTML).not.toMatch(/\b(text|bg|border)-(zinc|blue)-/);
  });
});

describe("the status tabs", () => {
  it("are New, Contacted, Qualified, Won and Lost, each with its count, opening on New", async () => {
    renderTab();
    await table();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "New (4)",
      "Contacted (3)",
      "Qualified (2)",
      "Won (1)",
      "Lost (0)",
    ]);
    expect(screen.getByRole("tab", { name: "New (4)" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(lists()[0].searchParams.get("status")).toBe("NEW");
  });

  it("reads the status, search and page from the URL", async () => {
    renderTab("tab=leads&status=QUALIFIED&q=acme&page=2");
    await table();
    const sent = lists()[0].searchParams;
    expect(lists()[0].pathname).toBe("/api/admin/leads");
    expect(sent.get("status")).toBe("QUALIFIED");
    expect(sent.get("search")).toBe("acme");
    expect(sent.get("page")).toBe("2");
    expect(
      screen.getByPlaceholderText("Organisation, contact name or email"),
    ).toHaveValue("acme");
  });

  it("puts a chosen status in the URL beside the page's tab", async () => {
    window.history.replaceState(
      null,
      "",
      "/dashboard/admin/organizations?tab=leads",
    );
    const replaceState = jest.spyOn(window.history, "replaceState");
    renderTab("tab=leads");
    await table();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Contacted (3)" }));
    expect(replaceState).toHaveBeenLastCalledWith(
      null,
      "",
      "/dashboard/admin/organizations?tab=leads&status=CONTACTED",
    );
    replaceState.mockRestore();
  });

  it("reads an empty New tab as caught up, and another empty tab by name", async () => {
    listed = [];
    const first = renderTab();
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    first.unmount();
    renderTab("status=CLOSED_WON");
    expect(await screen.findByText("No won leads")).toBeInTheDocument();
  });
});

describe("changing a status", () => {
  it("offers only the moves the pipeline allows from the lead's status", async () => {
    renderTab();
    const rows = await table();
    const select = rows.getByLabelText("Move from NEW");
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["", "Contacted", "Lost"]);
    expect(rows.getByTestId("status-shown")).toHaveTextContent("New");
  });

  it("a closed lead shows its status and no select", async () => {
    listed = [{ ...lead, status: "CLOSED_WON" }];
    renderTab("status=CLOSED_WON");
    const rows = await table();
    expect(rows.getByText("Won")).toBeInTheDocument();
    expect(rows.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("moves a lead on at once, asking for no reason and sending none", async () => {
    renderTab();
    await move("NEW", "CONTACTED");
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0][0]).toBe("/api/admin/leads/lead_1");
    expect(sentBody()).toEqual({ from: "NEW", status: "CONTACTED" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: "Acme moved to Contacted",
      }),
    );
    // The list and its counts are read again.
    await waitFor(() => expect(lists().length).toBeGreaterThan(1));
  });

  it("asks why before marking a lead lost, and sends nothing until a reason of five characters is given", async () => {
    renderTab();
    await move("NEW", "CLOSED_LOST");
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByText("Mark Acme as lost?")).toBeInTheDocument();
    const confirm = dialog.getByRole("button", { name: "Mark as lost" });
    fireEvent.change(dialog.getByLabelText("Why was it lost?"), {
      target: { value: "ok" },
    });
    expect(confirm).toBeDisabled();
    expect(patches()).toHaveLength(0);
  });

  it("marks a lead lost with the reason, trimmed", async () => {
    renderTab();
    await move("NEW", "CLOSED_LOST");
    const dialog = within(await screen.findByRole("dialog"));
    fireEvent.change(dialog.getByLabelText("Why was it lost?"), {
      target: { value: "  Chose another provider  " },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Mark as lost" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(sentBody()).toEqual({
      from: "NEW",
      status: "CLOSED_LOST",
      reason: "Chose another provider",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("says so when another operator moved the lead first", async () => {
    patchReply = {
      ok: false,
      status: 409,
      json: async () => ({
        error:
          "Lead is terminal or was advanced concurrently — reload the list.",
        code: "LEAD_NOT_CLAIMABLE",
      }),
    };
    renderTab();
    await move("NEW", "CONTACTED");
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "The lead was not moved",
          variant: "destructive",
        }),
      ),
    );
    await waitFor(() => expect(lists().length).toBeGreaterThan(1));
  });
});

describe("the source label", () => {
  it("has words for every source a lead is stored with", () => {
    for (const source of LEAD_SOURCES) {
      expect(leadSourceLabel(source)).toBe(LEAD_SOURCE_LABEL[source]);
      expect(leadSourceLabel(source)).not.toBe(source);
    }
    expect(LEAD_SOURCE_LABEL).toEqual({
      enterprise: "Enterprise demo",
      "team-training": "Team training",
    });
  });

  it("reads a value no form writes as Other, never the raw value", () => {
    expect(leadSourceLabel("ENTERPRISE")).toBe("Other");
    expect(leadSourceLabel("")).toBe("Other");
  });
});
