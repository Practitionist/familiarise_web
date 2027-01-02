/**
 * @vitest-environment jsdom
 */

/**
 * A finance reader without billing.manage (MAINTAINER, MANAGER) sees Billing
 * read-only: the page says so and names the role that can act, instead of
 * leaving controls missing with no reason.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgRole } from "@prisma/client";
import type { OrgSurface } from "@/lib/auth/org-permissions";

let mockRole: OrgRole = vi.hoisted(() => "MANAGER");
let mockUnusedCredit = vi.hoisted(() => 0);
const mockOrg = vi.hoisted(() => ({ orgActive: true, requiresPO: false }));

// The real permission matrix, with the viewer's role swapped per test.
vi.mock("../../app/dashboard/organization/[orgId]/useOrgRole", async () => {
  const { hasOrgPermission } = await vi.importActual<
    typeof import("../../lib/auth/org-permissions")
  >("../../lib/auth/org-permissions");
  return {
    useOrgRole: () => ({
      role: mockRole,
      isLoading: false,
      ...mockOrg,
      can: (surface: OrgSurface) =>
        hasOrgPermission({ role: mockRole }, surface),
    }),
    useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
  };
});
vi.mock(
  "../../app/dashboard/organization/[orgId]/billing/billing-api",
  async () => ({
    ...(await vi.importActual<
      typeof import("../../app/dashboard/organization/[orgId]/billing/billing-api")
    >("../../app/dashboard/organization/[orgId]/billing/billing-api")),
    fetchBilling: vi.fn(async function () {
      return {
        fundingSource: "INVOICE",
        walletLeftPaise: 0,
        memberPaid: false,
        unusedCreditPaise: mockUnusedCredit,
      };
    }),
  }),
);
vi.mock("../../lib/api/organizations/org-details", () => ({
  orgDetailsQueryKey: (id: string) => ["org-details", id],
  fetchOrgDetails: vi.fn(async function () {
    return {
      organization: { name: "Wipro Limited", status: "ACTIVE" },
    };
  }),
}));
// The page's panels each have their own pins; here they only take up a slot.
vi.mock(
  "../../app/dashboard/organization/[orgId]/billing/InvoicesPanel",
  () => ({ InvoicesPanel: () => null }),
);
vi.mock(
  "../../app/dashboard/organization/[orgId]/billing/AccruedUsagePanel",
  () => ({ AccruedUsagePanel: () => null }),
);
vi.mock("../../app/dashboard/organization/[orgId]/billing/WalletTab", () => ({
  WalletTab: () => null,
}));
vi.mock(
  "../../app/dashboard/organization/[orgId]/disputes/DisputesPanel",
  () => ({ DisputesPanel: () => null }),
);
vi.mock(
  "../../app/dashboard/organization/[orgId]/reimbursements/MemberSpendPanel",
  () => ({ MemberSpendPanel: () => null }),
);
vi.mock(
  "../../app/dashboard/organization/[orgId]/purchase-orders/PurchaseOrdersPanel",
  () => ({ PurchaseOrdersPanel: () => null }),
);
vi.mock(
  "../../app/dashboard/organization/[orgId]/purchase-orders/po-api",
  async (original) => ({
    ...(await original<object>()),
    fetchPurchaseOrders: vi.fn(async function () {
      return [
        {
          id: "po-1",
          poNumber: "WIPRO-PO-1",
          poDate: "2026-09-01T00:00:00.000Z",
          validUntil: null,
          totalAmountPaise: 500_000_000,
          remainingAmountPaise: 499_764_000,
          status: "ACTIVE",
          uploadedDocUrl: null,
          _count: { contracts: 1, invoices: 4 },
        },
      ];
    }),
  }),
);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/organization/org-1/billing",
}));

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BillingPageClient } from "../../app/dashboard/organization/[orgId]/billing/BillingPageClient";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(node: React.ReactNode): Promise<string> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    );
  });
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  return container.textContent ?? "";
}

describe("Billing for a reader without billing.manage", () => {
  const READ_ONLY_LINE =
    "You can look at everything here. Paying needs an owner or finance.";

  it.each<OrgRole>(["MANAGER", "MAINTAINER"])(
    "tells a %s who can act",
    async (role) => {
      mockRole = role;
      const text = await render(<BillingPageClient orgId="org-1" />);
      expect(text).toContain(READ_ONLY_LINE);
      expect(text).not.toContain("Ask for an invoice");
    },
  );

  it("says nothing extra to a role that can act", async () => {
    mockRole = "OWNER";
    const text = await render(<BillingPageClient orgId="org-1" />);
    expect(text).not.toContain(READ_ONLY_LINE);
  });
});

it("Billing says how much credit the next invoice will use, and nothing when there is none", async () => {
  mockRole = "OWNER";
  expect(await render(<BillingPageClient orgId="org-1" />)).not.toContain(
    "credit",
  );
  act(() => root.unmount());
  mockUnusedCredit = 680_000;
  expect(await render(<BillingPageClient orgId="org-1" />)).toContain(
    "₹6,800 credit, used on your next invoice.",
  );
  mockUnusedCredit = 0;
});

describe("Purchase orders for a reader without purchaseOrders.manage", async () => {
  // The page module above is a stub; the real panel is rendered here.
  const { PurchaseOrdersPanel } = await vi.importActual<
    typeof import("../../app/dashboard/organization/[orgId]/purchase-orders/PurchaseOrdersPanel")
  >(
    "../../app/dashboard/organization/[orgId]/purchase-orders/PurchaseOrdersPanel",
  );

  it("names who can act, in words, with no developer copy", async () => {
    mockRole = "MAINTAINER";
    const text = await render(<PurchaseOrdersPanel orgId="org-1" />);
    expect(text).toContain("Only an owner or finance can add or change one.");
    expect(text).toContain("1 contract, 4 invoices");
    expect(text).not.toContain("Caller-issued");
    expect(text).not.toContain("Cancel one to retire it");
    expect(text).not.toContain("Add one");
  });

  it("a suspended organisation can only add an order, and only when its invoices need one", async () => {
    mockRole = "OWNER";
    const text = await render(<PurchaseOrdersPanel orgId="org-1" />);
    expect(text).toContain("Add one");
    act(() => root.unmount());
    mockOrg.orgActive = false;
    expect(await render(<PurchaseOrdersPanel orgId="org-1" />)).not.toContain(
      "Add one",
    );
    act(() => root.unmount());
    mockOrg.requiresPO = true;
    expect(await render(<PurchaseOrdersPanel orgId="org-1" />)).toContain(
      "Add one",
    );
    expect(container.querySelector("[aria-label^='More for']")).toBeNull();
    Object.assign(mockOrg, { orgActive: true, requiresPO: false });
  });
});
