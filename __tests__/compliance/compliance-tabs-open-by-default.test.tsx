/**
 * The erasure and breach tabs open on the open work the Compliance badge
 * counts, and anything decided is a choice the operator makes: an old open
 * item is never hidden behind a page of newer, decided ones. The erasure
 * tab's status filter is covered in compliance-page.test.tsx.
 */
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockQuery = { value: "" };
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/compliance",
  useSearchParams: () => new URLSearchParams(mockQuery.value),
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
  }),
}));

import { CompliancePageClient } from "@/app/dashboard/(backoffice)/[tree]/compliance/CompliancePageClient";

const mockFetch = jest.fn();
const requested = () => mockFetch.mock.calls.map(([url]) => String(url));

function renderPage(query: string) {
  mockQuery.value = query;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <CompliancePageClient />
    </QueryClientProvider>,
  );
}

/** Picks History in the tab's Show select. */
async function showHistory() {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Show" }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("option", { name: "History" }));
}

beforeAll(() => {
  // Radix Select needs these two, which jsdom lacks.
  window.HTMLElement.prototype.hasPointerCapture = jest.fn();
  window.HTMLElement.prototype.scrollIntoView = jest.fn();
  // The breach tab's dialogs pick sheet or modal by viewport.
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  });
});

beforeEach(() => {
  mockFetch.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ data: [], total: 0, page: 1, pageSize: 20 }),
  });
  global.fetch = mockFetch;
});

it("erasure requests open on the badge's open work", async () => {
  renderPage("");
  await waitFor(() =>
    expect(requested()).toContain(
      "/api/admin/erasure-requests?open=1&page=1&limit=20",
    ),
  );
  expect(requested().some((url) => url.includes("open=0"))).toBe(false);
  expect(requested().some((url) => url.includes("status="))).toBe(false);
});

it("data breaches open on the badge's open work, and History asks for the decided ones", async () => {
  const route = "/api/admin/data-breaches";
  renderPage("tab=breaches");
  await waitFor(() =>
    expect(requested()).toContain(`${route}?open=1&page=1&limit=20`),
  );
  expect(requested().some((url) => url.includes("open=0"))).toBe(false);

  await showHistory();
  await waitFor(() =>
    expect(requested()).toContain(`${route}?open=0&page=1&limit=20`),
  );
});
