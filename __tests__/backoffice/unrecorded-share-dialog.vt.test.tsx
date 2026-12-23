/**
 * The Refunds row left to a person and its dialog show the payment as it
 * stands: opening the dialog reads the list again, and a row whose share later
 * refunds already cover offers no refund.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock(
  "@/components/dashboard/backoffice/BackofficeCapabilityProvider",
  () => ({
    useBackofficeCapability: () => ({ basePath: "/dashboard/admin" }),
  }),
);

import {
  RefundsNeedsAction,
  shareRefundCopy,
} from "@/components/dashboard/backoffice/refunds/RefundsNeedsAction";
import type { RefundNeed } from "@/components/dashboard/backoffice/refunds/refund-needs";

const row = (share: RefundNeed["share"]): RefundNeed => ({
  id: "row-1",
  message: "Payment pay-1: the seat was released",
  createdAt: "2026-12-01T10:00:00Z",
  paymentId: "pay-1",
  kind: "seat-share-unrecorded",
  sharePaise: 600_000,
  share,
});

const reads: RefundNeed[] = [];
beforeEach(() => {
  reads.length = 0;
  window.matchMedia = ((media: string) => ({
    matches: true,
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  // Each read answers the next state of the payment; the last one repeats.
  vi.stubGlobal("fetch", async () =>
    Response.json({ items: [reads.length > 1 ? reads.shift() : reads[0]] }),
  );
});

const open = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RefundsNeedsAction onRefund={vi.fn()} />
    </QueryClientProvider>,
  );

it("opens the refund on the figures read at the click, not on the ones listed before", async () => {
  reads.push(
    row({
      refundedPaise: 200_000,
      refundedSincePaise: 0,
      balancePaise: 600_000,
      capPaise: 600_000,
    }),
    row({
      refundedPaise: 300_000,
      refundedSincePaise: 100_000,
      balancePaise: 500_000,
      capPaise: 500_000,
    }),
  );
  open();

  fireEvent.click(
    (await screen.findAllByRole("button", { name: "Refund the share" }))[0],
  );

  const copy = await screen.findByText(
    /Refunded on the payment so far: ₹3,000\.00/,
  );
  expect(copy.textContent).toContain(
    "₹1,000.00 of it went out after this row was written",
  );
  expect(copy.textContent).toContain("Left on the payment: ₹5,000.00.");
  expect(copy.textContent).toContain("never more than the limit of ₹5,000.00");
});

it("offers only Nothing owed once later refunds cover the share", async () => {
  reads.push(
    row({
      refundedPaise: 700_000,
      refundedSincePaise: 600_000,
      balancePaise: 100_000,
      capPaise: 0,
    }),
  );
  open();

  expect(
    (await screen.findAllByRole("button", { name: "Nothing owed" })).length,
  ).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "Refund the share" })).toBeNull();
});

// ₹8,000 paid and ₹3,000 of the ₹6,000 share refunded before the row: ₹3,000 is owed, while the limit is the ₹5,000 left.
it("starts the operator from the row's figure, not from a limit that already nets the earlier refunds", () => {
  const copy = shareRefundCopy(
    row({
      refundedPaise: 300_000,
      refundedSincePaise: 0,
      balancePaise: 500_000,
      capPaise: 500_000,
    }),
  );
  expect(copy).toContain(
    "Enter the row's figure of ₹6,000.00 less each refund, made before or after the row, that already paid for this share",
  );
  expect(copy).toContain("never more than the limit of ₹5,000.00");
});
