/**
 * @vitest-environment jsdom
 */

/** Paging the disputes list keeps the old rows on screen, dimmed, until the next page lands. */

import { expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { DisputesPanel } from "../../app/dashboard/organization/[orgId]/disputes/DisputesPanel";

const PAGE_ONE = /page one row/;
const PAGE_TWO = /page two row/;

function dispute(id: string, reason: string) {
  return {
    id,
    disputeId: `d_${id}`,
    amountPaise: 10000,
    currency: "INR",
    reason,
    status: "WON",
    dueAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    payment: null,
    relationship: "BUYER",
  };
}

function body(rows: ReturnType<typeof dispute>[], offset: number) {
  return {
    data: rows,
    pagination: { total: 50, limit: 25, offset, hasMore: offset === 0 },
    stats: { totalCount: 50, openCount: 0, lostAmounts: [] },
  };
}

it("keeps page one's rows visible and busy while page two loads", async () => {
  let releasePageTwo: () => void = () => {};
  global.fetch = vi.fn((url: string) => {
    if (url.includes("offset=25")) {
      return new Promise((resolve) => {
        releasePageTwo = () =>
          resolve({
            ok: true,
            json: async () => body([dispute("2", "PAGE_TWO_ROW")], 25),
          });
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => body([dispute("1", "PAGE_ONE_ROW")], 0),
    });
  }) as unknown as typeof fetch;

  render(
    <QueryClientProvider client={new QueryClient()}>
      <DisputesPanel orgId="org1" />
    </QueryClientProvider>,
  );
  await screen.findAllByText(PAGE_ONE);

  fireEvent.click(screen.getByRole("button", { name: "Next" }));

  await waitFor(() =>
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull(),
  );
  expect(screen.getAllByText(PAGE_ONE).length).toBeGreaterThan(0);

  releasePageTwo();
  await screen.findAllByText(PAGE_TWO);
  expect(screen.queryByText(PAGE_ONE)).toBeNull();
  expect(document.querySelector('[aria-busy="true"]')).toBeNull();
});
