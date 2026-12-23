/**
 * The create-batch confirmation says the batch is held, not sent, while live
 * payouts are off; the typed slug confirmation stays in both modes. The approve
 * confirmation states the organisation's own rule and Familiarise's co-approval.
 */
import { beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

vi.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: vi.fn() }));
// Pins the create-batch dialog's copy; the dialog's own behaviour has its own suites.
vi.mock("@/components/dashboard/ConfirmDialog", () => ({
  ConfirmDialog: (props: {
    title: string;
    description: string;
    confirmLabel: string;
    requireTyped?: string;
    trigger?: ReactNode;
  }) =>
    props.trigger ? (
      <section data-testid="create-batch-dialog">
        <h2>{props.title}</h2>
        <p>{props.description}</p>
        <span>{props.confirmLabel}</span>
        <span>typed:{props.requireTyped}</span>
        {props.trigger}
      </section>
    ) : null,
}));

import { PayoutRunsPanel } from "@/app/dashboard/organization/[orgId]/payouts/PayoutRunsPanel";
import { ORG_PAYOUT_PLATFORM_APPROVAL_RULE } from "@/lib/payments/payouts/payout-requirements";

let served: unknown[] = [];
beforeEach(() => {
  served = [];
  global.fetch = vi.fn(async function () {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        data: served,
        pagination: {
          total: served.length,
          limit: 20,
          offset: 0,
          hasMore: false,
        },
        stats: served.length
          ? {
              totalPaidPaise: 0,
              totalTdsPaise: 0,
              pendingPaise: 0,
              counts: { total: served.length, PENDING: served.length },
            }
          : undefined,
      }),
    };
  }) as unknown as typeof fetch;
});

function renderPanel(livePayoutsEnabled: boolean) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PayoutRunsPanel
        orgId="org_1"
        orgSlug="acme"
        canManage
        canApprove
        livePayoutsEnabled={livePayoutsEnabled}
      />
    </QueryClientProvider>,
  );
  return screen.findByTestId("create-batch-dialog");
}

it("held mode says no money is sent and the batch still needs approval", async () => {
  const dialog = await renderPanel(false);
  expect(dialog).toHaveTextContent("Create a held payout batch?");
  expect(dialog).toHaveTextContent("no money is sent now");
  expect(dialog).toHaveTextContent("holds it");
  expect(dialog).toHaveTextContent(
    "still needs an Owner or Billing admin's approval, and is sent once transfers go live",
  );
  expect(dialog).toHaveTextContent("Create held batch");
  expect(
    screen.getByRole("button", { name: "Create payout batch" }),
  ).toBeTruthy();
  expect(dialog).toHaveTextContent("typed:acme");
});

it("live mode keeps the next-payout-run copy", async () => {
  const dialog = await renderPanel(true);
  expect(dialog).toHaveTextContent("Create a payout batch?");
  expect(dialog).toHaveTextContent(
    "This rolls every settled earning from the last 30 days into one batch for the next payout run. It can't be undone from here.",
  );
  expect(dialog).toHaveTextContent("Create batch");
  expect(dialog).not.toHaveTextContent("held");
  expect(dialog).toHaveTextContent("typed:acme");
});

it("approve says who approves, the one-person path, and when Familiarise approves too", async () => {
  served = [
    {
      id: "op_1",
      amountPaise: 6_000_000,
      netPayoutPaise: 6_000_000,
      grossRevenuePaise: 6_000_000,
      platformFeePaise: 0,
      refundsPaise: 0,
      tdsAmountPaise: null,
      clawbackRecoveredPaise: 0,
      currency: "INR",
      status: "PENDING",
      periodStart: "2026-11-01T00:00:00.000Z",
      periodEnd: "2026-11-30T00:00:00.000Z",
      processedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      platformApprovalRequiredAt: null,
      platformHeldAt: null,
    },
  ];
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PayoutRunsPanel
        orgId="org_1"
        orgSlug="acme"
        canManage={false}
        canApprove
        livePayoutsEnabled
      />
    </QueryClientProvider>,
  );
  const dialog = await screen.findByTestId("create-batch-dialog");
  expect(dialog).toHaveTextContent("Approve this payout batch?");
  expect(dialog).toHaveTextContent(
    `A batch ${ORG_PAYOUT_PLATFORM_APPROVAL_RULE}, also waits for Familiarise to approve it.`,
  );
  expect(dialog).toHaveTextContent(
    "If you are the only one here who can approve payouts, you approve your own batch by typing the organization's slug.",
  );
});
