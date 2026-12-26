/**
 * The freeze link POSTs only to the account it names: no `?org=` freezes the
 * personal account, a valid one the organization's, and a damaged one nothing.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null, isPending: false }),
}));

import FreezePayoutsPage from "@/app/dashboard/payouts/freeze/page";

const PERSONAL = "/api/expert/payout-accounts/freeze";
const ORG_FREEZE = "/api/organizations/org_1/payout-account/freeze";

type Reply = { status: number; body: unknown };
let replies: Record<string, Reply> = {};
const mockFetch = vi.fn(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const reply = replies[`${init?.method ?? "GET"} ${url}`] ??
      replies[url] ?? { status: 404, body: {} };
    return {
      ok: reply.status < 400,
      status: reply.status,
      json: async () => reply.body,
    };
  },
);

beforeEach(() => {
  mockFetch.mockClear();
  replies = {};
  global.fetch = mockFetch as unknown as typeof fetch;
});

function renderPage(search: string) {
  mockSearch = search;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <FreezePayoutsPage />
    </QueryClientProvider>,
  );
}

const freezePosts = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method === "POST")
    .map(([input]) => String(input));

const CHANGE = {
  organizationName: "Acme Learning",
  account: {
    last4: "9034",
    changedAt: "2027-01-12T09:11:00.000Z",
    changedBy: "Ananya Rao",
    stopped: false,
  },
  waitingPaise: 9_684_000,
  sentPaise: 0,
};
const answer = (body: object, status = 200) => {
  replies[`GET ${ORG_FREEZE}`] = { status, body };
};

it("a damaged ?org= offers no button and sends nothing", async () => {
  renderPage("?org=abc%2F..%2Fx");
  expect(await screen.findByText(/link isn’t complete/)).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("link", { name: "Get help" })).toHaveAttribute(
    "href",
    "/dashboard/go/auto/support",
  );
  expect(mockFetch).not.toHaveBeenCalled();
});

it("an empty ?org= is damaged too, not the personal account", () => {
  renderPage("?org=");
  expect(screen.queryByRole("button")).toBeNull();
  expect(mockFetch).not.toHaveBeenCalled();
});

it("a valid ?org= says who changed what, and stops only that organisation", async () => {
  answer(CHANGE);
  replies[`POST ${ORG_FREEZE}`] = { status: 200, body: { frozen: true } };
  renderPage("?org=org_1");

  expect(
    await screen.findByText("Did you change Acme Learning’s bank account?"),
  ).toBeInTheDocument();
  expect(screen.getByText("Ananya Rao")).toBeInTheDocument();
  expect(screen.getByText("₹96,840")).toBeInTheDocument();
  expect(freezePosts()).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Stop payouts" }));
  expect(await screen.findByText("Payouts are stopped")).toBeInTheDocument();
  expect(freezePosts()).toEqual([ORG_FREEZE]);
  expect(screen.getByRole("link", { name: "Back to payouts" })).toHaveAttribute(
    "href",
    "/dashboard/organization/org_1/payouts",
  );
});

it("says what stopping can't bring back", async () => {
  answer({ ...CHANGE, sentPaise: 3_120_000 });
  renderPage("?org=org_1");
  expect(
    await screen.findByText(/₹31,200 is already with the bank/),
  ).toBeInTheDocument();
});

it("payouts stopped earlier read as stopped", async () => {
  answer({ ...CHANGE, account: { ...CHANGE.account, stopped: true } });
  renderPage("?org=org_1");
  expect(await screen.findByText("Payouts are stopped")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stop payouts" })).toBeNull();
});

it.each([
  [403, "Only an owner can stop payouts"],
  [500, "We couldn’t load this"],
])("a %i offers no Stop button and says so", async (status, title) => {
  answer({ error: "no" }, status);
  renderPage("?org=org_1");
  expect(await screen.findByText(title)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Stop payouts" })).toBeNull();
  expect(screen.getByRole("link", { name: "Get help" })).toBeInTheDocument();
  expect(freezePosts()).toEqual([]);
});

it("a stop that fails keeps the button and says nothing was stopped", async () => {
  answer(CHANGE);
  replies[`POST ${ORG_FREEZE}`] = { status: 500, body: {} };
  renderPage("?org=org_1");
  fireEvent.click(await screen.findByRole("button", { name: "Stop payouts" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Payouts weren’t stopped.",
  );
  expect(screen.getByRole("button", { name: "Stop payouts" })).toBeEnabled();
});

it("no ?org= names the personal account and POSTs only to its endpoint", async () => {
  replies[PERSONAL] = { status: 200, body: { ok: true } };
  renderPage("");
  expect(
    screen.getByText(/your personal expert payout account/),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Freeze payouts" }));
  expect(await screen.findByText(/Payouts are frozen/)).toBeInTheDocument();
  expect(freezePosts()).toEqual([PERSONAL]);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it("a refused freeze keeps the button and says so", async () => {
  replies[PERSONAL] = { status: 500, body: {} };
  renderPage("");
  fireEvent.click(screen.getByRole("button", { name: "Freeze payouts" }));
  expect(
    await screen.findByText(
      "Payouts were not frozen. Try again or contact support.",
    ),
  ).toBeInTheDocument();
});
