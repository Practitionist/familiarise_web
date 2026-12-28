/**
 * Workspace Spend and Overview: the headline totals cover active organisations
 * only; a deactivated organisation sits in a collapsed group on both pages.
 */

import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const ACTIVE = vi.hoisted(() => "org-wipro");
const GONE = vi.hoisted(() => "org-qa-pool");

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: {
      findMany: async () => [
        {
          id: "m-wipro",
          role: "OWNER",
          status: "ACTIVE",
          organizationId: ACTIVE,
          organization: {
            id: ACTIVE,
            canSponsor: true,
            canHost: false,
            brandingProfile: null,
            name: "Wipro Limited",
            slug: "wipro",
            status: "ACTIVE",
            billingAccount: {
              id: "ba-wipro",
              walletBalancePaise: 0,
              minBalancePaise: null,
              currency: "INR",
              fundingSource: "INVOICE",
            },
          },
        },
        {
          id: "m-pool",
          role: "OWNER",
          status: "ACTIVE",
          organizationId: GONE,
          organization: {
            id: GONE,
            canSponsor: true,
            canHost: false,
            brandingProfile: null,
            name: "qa2205 Pool Org",
            slug: "qa2205-pool",
            status: "DEACTIVATED",
            billingAccount: {
              id: "ba-pool",
              walletBalancePaise: 4_000_000,
              minBalancePaise: null,
              currency: "INR",
              fundingSource: "WALLET",
            },
          },
        },
      ],
      groupBy: async () => [
        { organizationId: ACTIVE, _count: { _all: 25 } },
        { organizationId: GONE, _count: { _all: 3 } },
      ],
    },
    organizationInvoice: {
      findMany: async () => [
        {
          id: "inv-wipro",
          billingAccountId: "ba-wipro",
          status: "ISSUED",
          totalPaise: 118_000,
        },
        {
          id: "inv-pool",
          billingAccountId: "ba-pool",
          status: "ISSUED",
          totalPaise: 50_000,
        },
      ],
    },
  },
}));

// Nothing credited or part paid here; the database tier covers both.
vi.mock("@/lib/payments/billing/org-invoice-settlement", () => ({
  outstandingPaiseByInvoice: async (
    _db: unknown,
    invoices: { id: string; totalPaise: number }[],
  ) => new Map(invoices.map((i) => [i.id, i.totalPaise])),
}));

let mockRollup: unknown;
vi.mock(
  "@/app/dashboard/org-workspace/[orgWorkspaceId]/hooks/useWorkspaceBilling",
  () => ({
    useWorkspaceBilling: () => ({
      data: mockRollup,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    }),
  }),
);

import {
  getOperatorOrganizations,
  getWorkspaceBillingRollup,
} from "@/lib/data/org-workspace";
import { HomePageClient } from "@/app/dashboard/org-workspace/[orgWorkspaceId]/home/HomePageClient";
import { BillingPageClient } from "@/app/dashboard/org-workspace/[orgWorkspaceId]/billing/BillingPageClient";
import { formatCurrencyTotals } from "@/app/dashboard/org-workspace/[orgWorkspaceId]/currency-totals";

describe("workspace Spend", () => {
  it("totals only active organisations", async () => {
    const rollup = await getWorkspaceBillingRollup("u-owner");
    expect(rollup.summary).toEqual({
      activeOrgs: 1,
      inactiveOrgs: 1,
      totalActiveMembers: 25,
      outstandingByCurrency: [{ currency: "INR", paise: 118_000 }],
      walletByCurrency: [{ currency: "INR", paise: 0 }],
    });
    expect(rollup.perOrg.map((o) => o.organizationId)).toEqual([ACTIVE, GONE]);
    expect(formatCurrencyTotals([])).toBe("—");
  });

  it("lists a deactivated organisation apart, outside the headline", async () => {
    mockRollup = await getWorkspaceBillingRollup("u-owner");
    render(<BillingPageClient orgWorkspaceId="ws-1" />);

    const tile = (label: string) =>
      screen.getAllByText(label)[0]?.parentElement;
    expect(tile("To pay")).toHaveTextContent(/₹1,1801 organisation$/);
    expect(tile("In wallets")).toHaveTextContent(/₹00 organisations$/);
    expect(tile("Members")).toHaveTextContent(/251 organisation$/);

    const group = screen
      .getByText("Not open, and left out of the totals")
      .closest("section");
    expect(group).not.toBeNull();
    expect(within(group!).getByText("Deactivated")).toBeInTheDocument();
    expect(group).toContainElement(screen.getByText("qa2205 Pool Org"));
    expect(group).not.toContainElement(screen.getByText("Wipro Limited"));
  });

  it("Overview lists a deactivated organisation under Not open", async () => {
    mockRollup = await getWorkspaceBillingRollup("u-owner");
    const client = new QueryClient();
    client.setQueryData(
      ["org-workspace-orgs"],
      await getOperatorOrganizations("u-owner"),
    );
    render(
      <QueryClientProvider client={client}>
        <HomePageClient orgWorkspaceId="ws-1" />
      </QueryClientProvider>,
    );

    const section = (title: RegExp) =>
      screen.getByRole("heading", { name: title }).closest("section");
    const closed = section(/^Not open/);
    expect(closed).toContainElement(screen.getByText("qa2205 Pool Org"));
    expect(closed).toHaveTextContent("Deactivated");
    expect(section(/^You own/)).toContainElement(
      screen.getByText("Wipro Limited"),
    );
    // Its wallet money is never offered as something to act on or show.
    expect(screen.queryByText(/₹40,000/)).toBeNull();
  });
});
