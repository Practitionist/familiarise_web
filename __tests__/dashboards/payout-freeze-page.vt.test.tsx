/**
 * The freeze link POSTs only to the account it names: no `?org=` freezes the
 * personal account, a valid one the organization's, and a damaged one nothing.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

let mockSearch = vi.hoisted(() => "");
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockSearch),
}));

import FreezePayoutsPage from "@/app/dashboard/payouts/freeze/page";

const PERSONAL = "/api/consultant/payout-accounts/freeze";
const ORG_FREEZE = "/api/organizations/org_1/payout-account/freeze";

type Reply = { status: number; body: unknown };
let replies: Record<string, Reply> = {};
const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  const reply = replies[url] ?? { status: 404, body: {} };
  return {
    ok: reply.status < 400,
    status: reply.status,
    json: async () => reply.body,
  };
});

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
    .map(([input]) => String(input))
    .filter((url) => url.endsWith("/freeze"));

it("a damaged ?org= offers no Freeze button and sends nothing", async () => {
  renderPage("?org=abc%2F..%2Fx");
  expect(
    await screen.findByText(/looks damaged or incomplete/),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Freeze payouts" })).toBeNull();
  expect(screen.getByRole("link", { name: "Contact support" })).toHaveAttribute(
    "href",
    "/dashboard/go/auto/support",
  );
  expect(mockFetch).not.toHaveBeenCalled();
});

it("an empty ?org= is damaged too, not the personal account", () => {
  renderPage("?org=");
  expect(screen.queryByRole("button", { name: "Freeze payouts" })).toBeNull();
  expect(mockFetch).not.toHaveBeenCalled();
});

it("a valid ?org= names the organization and POSTs only to its endpoint", async () => {
  replies["/api/organizations/org_1"] = {
    status: 200,
    body: { organization: { id: "org_1", name: "Acme Learning" } },
  };
  replies[ORG_FREEZE] = { status: 200, body: { ok: true } };
  renderPage("?org=org_1");

  const button = screen.getByRole("button", { name: "Freeze payouts" });
  expect(button).toBeDisabled();
  expect(
    await screen.findByText("Freeze payouts for Acme Learning?"),
  ).toBeInTheDocument();
  await waitFor(() => expect(button).toBeEnabled());

  fireEvent.click(button);
  expect(await screen.findByText(/Payouts are frozen/)).toBeInTheDocument();
  expect(freezePosts()).toEqual([ORG_FREEZE]);
  expect(
    screen.getByRole("link", { name: "Back to organization payouts" }),
  ).toHaveAttribute("href", "/dashboard/organization/org_1/payouts");
});

it("an organization the viewer cannot read offers no Freeze button", async () => {
  replies["/api/organizations/org_1"] = {
    status: 403,
    body: { error: "Forbidden" },
  };
  renderPage("?org=org_1");
  expect(
    await screen.findByText(
      /may not have access to this organization's payouts/,
    ),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Freeze payouts" })).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  expect(freezePosts()).toEqual([]);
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
