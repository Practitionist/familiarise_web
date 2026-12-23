/**
 * What approving a payout promises, on the three screens that approve one: while live payouts are off it says
 * the money is held, and never that the next payout run sends it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeAll, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/admin/money/payouts",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/lib/auth/reauth-client", () => ({ fetchWithReauth: vi.fn() }));

import { PayoutRunsPanel } from "@/app/dashboard/organization/[orgId]/payouts/PayoutRunsPanel";
import { BackofficeCapabilityProvider } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { OrgPayoutsTab } from "@/components/dashboard/backoffice/payouts/OrgPayoutsTab";
import { PayoutsList } from "@/components/dashboard/backoffice/payouts/PayoutsList";

const AT = "2026-12-01T00:00:00.000Z";
const page = (row: object) => ({
  payouts: [row],
  pagination: { total: 1, limit: 20, offset: 0, hasMore: false },
});
const EXPERT_PAYOUT = page({
  id: "payout-1",
  expertProfileId: "profile-1",
  consultantUserId: "user-1",
  consultantName: "Asha Rao",
  consultantEmail: null,
  amountPaise: 900_000,
  currency: "INR",
  status: "PENDING",
  method: "BANK_TRANSFER",
  provider: "RAZORPAY",
  isInstant: false,
  earningsCount: 3,
  approvedAt: null,
  processedAt: null,
  failureReason: null,
  gatewayUtr: null,
  createdAt: AT,
  mustPayByAt: null,
});
const ORG_PAYOUT = {
  ...page({
    id: "org-payout-1",
    organizationId: "org-1",
    organization: { name: "Acme Learning", slug: "acme" },
    amountPaise: 900_000,
    currency: "INR",
    status: "PENDING",
    createdAt: AT,
    platformApprovalRequiredAt: AT,
    platformHeldAt: null,
    createdByUser: null,
    orgApprovedByUser: null,
    approvedByUser: null,
  }),
  organization: null,
};
const OWNER_BATCHES = {
  data: [
    {
      id: "org-payout-1",
      amountPaise: 900_000,
      netPayoutPaise: 900_000,
      grossRevenuePaise: 900_000,
      platformFeePaise: 0,
      refundsPaise: 0,
      tdsAmountPaise: null,
      clawbackRecoveredPaise: 0,
      currency: "INR",
      status: "PENDING",
      periodStart: AT,
      periodEnd: AT,
      processedAt: null,
      createdAt: AT,
      platformApprovalRequiredAt: null,
      platformHeldAt: null,
    },
  ],
  pagination: { total: 1, limit: 25, offset: 0, hasMore: false },
  stats: {
    totalPaidPaise: 0,
    totalTdsPaise: 0,
    pendingPaise: 0,
    counts: { total: 1, PENDING: 1 },
  },
};

const SCREENS: [string, unknown, (live: boolean) => ReactNode][] = [
  [
    "an expert payout",
    EXPERT_PAYOUT,
    (live) => <PayoutsList livePayoutsEnabled={live} />,
  ],
  [
    "an organisation payout's co-approval",
    ORG_PAYOUT,
    (live) => <OrgPayoutsTab livePayoutsEnabled={live} />,
  ],
  [
    "an owner's own batch",
    OWNER_BATCHES,
    (live) => (
      <PayoutRunsPanel
        orgId="org-1"
        orgSlug="acme"
        canManage={false}
        canApprove
        livePayoutsEnabled={live}
      />
    ),
  ],
];

beforeAll(() => {
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

async function approvalDialog(body: unknown, ui: ReactNode) {
  global.fetch = vi.fn(async () => Response.json(body));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BackofficeCapabilityProvider
        value={{
          tree: "admin",
          basePath: "/dashboard/admin",
          role: "ADMIN",
          audience: "ADMIN",
        }}
        viewerId="admin-1"
      >
        {ui}
      </BackofficeCapabilityProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "Approve" }))[0],
  );
  return screen.findByRole("dialog");
}

it.each(SCREENS)(
  "%s is held while transfers are off",
  async (_case, body, ui) => {
    const dialog = await approvalDialog(body, ui(false));
    expect(dialog).toHaveTextContent(
      /aren't switched on yet.*held.*sent once transfers go live/,
    );
    expect(dialog).not.toHaveTextContent(/next payout run/);
  },
);

it.each(SCREENS)(
  "%s goes out with the next run once transfers are live",
  async (_case, body, ui) => {
    const dialog = await approvalDialog(body, ui(true));
    expect(dialog).toHaveTextContent(/next payout run/);
    expect(dialog).not.toHaveTextContent(/switched on yet/);
  },
);
