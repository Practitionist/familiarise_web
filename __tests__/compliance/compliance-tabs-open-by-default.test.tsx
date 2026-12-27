/**
 * The erasure and breach tabs open on the open work the Compliance badge
 * counts, and anything decided is a choice the operator makes: an old open
 * item is never hidden behind a page of newer, decided ones. The erasure
 * tab's status filter is covered in compliance-page.test.tsx.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockQuery = vi.hoisted(() => ({ value: "" }));
// The tab counts read the queues for the viewer's tree.
vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/compliance",
  useSearchParams: () => new URLSearchParams(mockQuery.value),
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
  }),
}));

import { CompliancePageClient } from "@/app/dashboard/(backoffice)/[tree]/compliance/CompliancePageClient";

const mockFetch = vi.fn();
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
  window.HTMLElement.prototype.hasPointerCapture = vi.fn();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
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
