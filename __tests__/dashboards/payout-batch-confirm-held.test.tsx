/**
 * The create-batch confirmation says the batch is held, not sent, while live
 * payouts are off; the typed slug confirmation stays in both modes.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

jest.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: jest.fn() }));
// Pins the create-batch dialog's copy; the dialog's own behaviour has its own suites.
jest.mock("@/components/dashboard/ConfirmDialog", () => ({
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

beforeEach(() => {
  global.fetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [],
      pagination: { total: 0, limit: 20, offset: 0, hasMore: false },
    }),
  })) as unknown as typeof fetch;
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
