import { afterEach, expect, it, vi } from "vitest";
import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/admin/money/refunds",
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      tree: "admin",
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
vi.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: vi.fn() }),
}));
vi.mock("../../components/dashboard/backoffice/money/RefundDoorDialog", () => ({
  RefundDoorDialog: () => null,
}));

import { RefundsPage } from "../../components/dashboard/shared/RefundsPage";

/** The Needs action table; the same rows also render as cards for narrow screens. */
const table = () => within(screen.getByRole("table"));

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

it("lists an unsent support refund and links its case instead of a refund button", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      items: [
        {
          id: "rec_1",
          message:
            "Support case SR-2026-0042: an approved refund of ₹3000.00 failed. Retry or void it on the case.",
          createdAt: "2026-10-20T12:00:00.000Z",
          paymentId: "pay_1",
          occurrenceId: null,
          unitPaise: null,
          kind: "support-recommendation",
          caseId: "case_1",
        },
      ],
    }),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
  expect(
    (await screen.findAllByText(/SR-2026-0042: an approved refund/)).length,
  ).toBeGreaterThan(0);
  expect(table().getByRole("link", { name: "Open case" })).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case_1",
  );
  expect(table().getByRole("link", { name: "Open payment" })).toHaveAttribute(
    "href",
    "/dashboard/admin/payments/pay_1",
  );
  expect(
    screen.queryByRole("button", { name: "Return credits" }),
  ).not.toBeInTheDocument();
  // The tab is the default view and carries the list's own count.
  expect(screen.getByRole("tab", { name: "Needs action (1)" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

it("keeps a session-count remedy's record refs in its details, not its message", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      items: [
        {
          id: "rec_2",
          message:
            "Support case SR-2026-0043: an approved refund of ₹1800.00 failed. Retry or void it on the case. The plan end is waiting for this refund: retry it or void it.",
          createdAt: "2026-10-20T12:00:00.000Z",
          paymentId: "pay_2",
          kind: "support-recommendation",
          caseId: "case_2",
          details: "Plan sub_2 · refund rec_2",
        },
      ],
    }),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
  expect(
    (await screen.findAllByText(/The plan end is waiting for this refund/))
      .length,
  ).toBeGreaterThan(0);
  expect(table().getByText("Details")).toBeInTheDocument();
  expect(table().getByText("Plan sub_2 · refund rec_2")).toBeInTheDocument();
  expect(table().getByRole("link", { name: "Open case" })).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case_2",
  );
});

it("offers Record the amount taken, and no hand refund, on a dispute waiting seven days for its figure, and nowhere else", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      items: [
        {
          id: "dispute-figure:dsp_row_3",
          message:
            "Asha Rao is owed a refund of ₹6,000.00 on a booking that waits for what the bank took on a dispute closed on 1 Dec 2026, and no figure has arrived in 7 days.",
          createdAt: "2026-12-08T00:00:00.000Z",
          paymentId: "pay_3",
          kind: "dispute-awaiting-figure",
          disputeRowId: "dsp_row_3",
        },
        {
          id: "stuck-owed:pay_4",
          message: "Ravi is owed a refund of ₹500.00 that failed 3 times.",
          createdAt: "2026-12-08T00:00:00.000Z",
          paymentId: "pay_4",
          kind: "stuck-owed-refund",
        },
      ],
    }),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
  expect(
    (await screen.findAllByText(/Asha Rao is owed/)).length,
  ).toBeGreaterThan(0);
  expect(
    table().getAllByRole("button", { name: "Record the amount taken" }),
  ).toHaveLength(1);
  // The failed marker's row only; none on the dispute's row.
  expect(table().getAllByRole("button", { name: "Issue refund" })).toHaveLength(
    1,
  );
});

it("names the three ways to refund in plain words, with no door or ladder wording", async () => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ items: [] }),
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RefundsPage />
    </QueryClientProvider>,
  );
  await screen.findByText("All caught up");
  for (const name of [
    "Issue refund",
    "Override the refund amount",
    "Give the sessions back as credit",
  ]) {
    expect(screen.getByRole("button", { name })).toBeInTheDocument();
  }
  const text = document.body.textContent ?? "";
  expect(text).not.toMatch(/\bdoors?\b/i);
  expect(text).not.toMatch(/ladder/i);
  expect(text).not.toContain("Total");
  expect(text).not.toContain("Succeeded");
});
