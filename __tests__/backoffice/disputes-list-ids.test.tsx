import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPush = jest.fn();
jest.mock(
  "../../components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({
      basePath: "/dashboard/admin",
      can: () => true,
    }),
  }),
);
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/dashboard/admin/money/disputes",
  useSearchParams: () => new URLSearchParams(),
}));

import { DisputesPage } from "../../components/dashboard/shared/DisputesPage";

const DISPUTE_ID = "disp_Q1w2e3r4t5y6u7i8";
const ROW_ID = "0199a1b2-c3d4-7e5f-8a6b-0123456789ab";

const originalFetch = global.fetch;
const originalClipboard = navigator.clipboard;
const writeText = jest.fn().mockResolvedValue(undefined);

beforeEach(() => {
  mockPush.mockReset();
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      disputes: [
        {
          id: ROW_ID,
          disputeId: DISPUTE_ID,
          amountPaise: 150_000,
          currency: "INR",
          status: "NEEDS_RESPONSE",
          reason: null,
          paymentGateway: "RAZORPAY",
          dueBy: null,
          createdAt: "2026-11-01T04:00:00.000Z",
          payment: null,
        },
      ],
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
      urgentDisputes: 0,
      urgentEvidence: {
        open: 0,
        deadlinePassed: 0,
        notOpen: 0,
        otherGateway: 0,
      },
      stats: { underReviewCount: 0, wonCount: 0 },
    }),
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: originalClipboard,
  });
});

it("shows a dispute's ids in full, each with a copy button that does not open the row", async () => {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <DisputesPage apiEndpoint="/api/admin/disputes" />
    </QueryClientProvider>,
  );

  expect((await screen.findAllByText(DISPUTE_ID)).length).toBeGreaterThan(0);
  expect(screen.getAllByText(ROW_ID).length).toBeGreaterThan(0);

  fireEvent.click(
    screen.getAllByRole("button", { name: "Copy Dispute ID" })[0],
  );
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(DISPUTE_ID));
  fireEvent.click(
    screen.getAllByRole("button", { name: "Copy Internal ID" })[0],
  );
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(ROW_ID));
  expect(mockPush).not.toHaveBeenCalled();
});
