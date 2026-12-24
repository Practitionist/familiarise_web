/**
 * Find in the back office lists the record a pasted id names ahead of the
 * pages, and Enter opens only what the text now in the box found. Outside the
 * back office Find stays a page jump and never calls the lookup.
 */
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));

import { FindDialog } from "@/components/dashboard/FindDialog";
import type { FindEntry } from "@/lib/dashboard/nav/find-index";

const ENTRIES: FindEntry[] = [
  {
    label: "Payments",
    href: "/dashboard/admin/money/payments",
    group: "Money",
    keywords: "payments",
  },
];

const RECORD = {
  kind: "payment",
  id: "p-1",
  title: "Payment of ₹1,200.00",
  detail: "Succeeded · Asha K",
  href: "/dashboard/admin/payments/p-1",
};

const mockFetch = vi.fn();

function open(lookupTree?: "admin" | "staff") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <FindDialog
        open
        onOpenChange={() => undefined}
        entries={ENTRIES}
        lookupTree={lookupTree}
      />
    </QueryClientProvider>,
  );
  return screen.getByRole("combobox");
}

beforeAll(() => {
  // The dialog picks sheet or modal by viewport; jsdom has no matchMedia.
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
  vi.clearAllMocks();
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ results: [RECORD] }),
  });
  global.fetch = mockFetch;
});

it("lists the record a pasted payment id names and opens it on Enter", async () => {
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay_Abc123" } });
  const option = await screen.findByRole("option", {
    name: /Payment of ₹1,200.00/,
  });
  expect(option).toHaveTextContent("Succeeded · Asha K");
  expect(mockFetch).toHaveBeenCalledWith(
    "/api/backoffice/lookup?tree=admin&q=pay_Abc123",
  );
  fireEvent.keyDown(box, { key: "Enter" });
  expect(mockPush).toHaveBeenCalledWith("/dashboard/admin/payments/p-1");
});

it("lists records ahead of the pages that match the same text", async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      results: [
        {
          kind: "person",
          id: "u-1",
          title: "Payal Shah",
          detail: "payal@example.test · Learner",
          href: "/dashboard/admin/users/u-1",
        },
      ],
    }),
  });
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay" } });
  await screen.findByRole("option", { name: /Payal Shah/ });
  const labels = screen.getAllByRole("option").map((o) => o.textContent);
  expect(labels[0]).toContain("Payal Shah");
  expect(labels[1]).toContain("Payments");
});

it("never opens a record an earlier query found once the text has changed", async () => {
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay_Abc123" } });
  await screen.findByRole("option", { name: /Payment of/ });
  fireEvent.change(box, { target: { value: "pay_Abc1234" } });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(mockPush).not.toHaveBeenCalled();
  expect(screen.queryByRole("option", { name: /Payment of/ })).toBeNull();
});

it("stays a page jump outside the back office", async () => {
  const box = open();
  fireEvent.change(box, { target: { value: "payments" } });
  expect(await screen.findByRole("option", { name: "Payments" })).toBeVisible();
  await waitFor(() => expect(mockFetch).not.toHaveBeenCalled());
});

it("offers a found record's trace after the record, and opens it", async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      results: [{ ...RECORD, trace: { kind: "payment", id: "p-1" } }],
    }),
  });
  const box = open("staff");
  fireEvent.change(box, { target: { value: "pay_Abc123" } });
  const trace = await screen.findByRole("option", { name: /Open in Trace/ });
  expect(trace).toHaveTextContent("Payment of ₹1,200.00");
  const labels = screen.getAllByRole("option").map((o) => o.textContent);
  expect(labels[0]).toContain("Payment of ₹1,200.00");
  expect(labels[1]).toContain("Open in Trace");
  fireEvent.click(trace);
  expect(mockPush).toHaveBeenCalledWith(
    "/dashboard/staff/trace?kind=payment&id=p-1",
  );
});

it("offers no trace for a record the lookup gave none", async () => {
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay_Abc123" } });
  await screen.findByRole("option", { name: /Payment of/ });
  expect(screen.queryByRole("option", { name: /Open in Trace/ })).toBeNull();
});

it("says the lookup failed, not that nothing matches, and looks again on Try again", async () => {
  mockFetch.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay_Abc123" } });

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The record lookup failed, so only pages are listed.",
  );
  expect(screen.queryByText(/Nothing matches/)).toBeNull();
  expect(screen.queryByRole("option")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(
    await screen.findByRole("option", { name: /Payment of ₹1,200.00/ }),
  ).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it("still lists the pages that match while the record lookup has failed", async () => {
  mockFetch.mockResolvedValue({ ok: false, json: async () => ({}) });
  const box = open("admin");
  fireEvent.change(box, { target: { value: "payments" } });
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /Payments/ })).toBeInTheDocument();
});

it("says nothing matches when the lookup answered with no record", async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ results: [] }),
  });
  const box = open("admin");
  fireEvent.change(box, { target: { value: "pay_Nope" } });
  expect(await screen.findByText(/Nothing matches/)).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});
