import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ tree: "admin" }),
}));
jest.mock(
  "../../components/dashboard/backoffice/money/RefundDoorDialog",
  () => ({
    RefundDoorDialog: () => null,
  }),
);

import { RefundDoorsPanel } from "../../components/dashboard/backoffice/money/RefundsTab";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

it("lists an unsent support refund and links its case instead of a refund door", async () => {
  global.fetch = jest.fn().mockResolvedValue({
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
      <RefundDoorsPanel />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText(/SR-2026-0042: an approved refund/),
  ).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open case" })).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case_1",
  );
  expect(
    screen.queryByRole("button", { name: "Return credits" }),
  ).not.toBeInTheDocument();
});

it("keeps a session-count remedy's record refs in its details, not its message", async () => {
  global.fetch = jest.fn().mockResolvedValue({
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
      <RefundDoorsPanel />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText(/The plan end is waiting for this refund/),
  ).toBeInTheDocument();
  expect(screen.getByText("Details")).toBeInTheDocument();
  expect(screen.getByText("Plan sub_2 · refund rec_2")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open case" })).toHaveAttribute(
    "href",
    "/dashboard/admin/support/c_case_2",
  );
});

it("offers Record the amount taken, and no hand refund, on a dispute waiting seven days for its figure, and nowhere else", async () => {
  global.fetch = jest.fn().mockResolvedValue({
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
      <RefundDoorsPanel />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Asha Rao is owed/)).toBeInTheDocument();
  expect(
    screen.getAllByRole("button", { name: "Record the amount taken" }),
  ).toHaveLength(1);
  // The panel's own door and the failed marker's row; none on the dispute's row.
  expect(screen.getAllByRole("button", { name: "Issue refund" })).toHaveLength(
    2,
  );
});
