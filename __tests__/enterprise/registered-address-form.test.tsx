/**
 * The registered address an invoice needs can be entered in Tax and address
 * and the create wizard, and Billing says when its absence holds invoices.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgRole } from "@prisma/client";
import type { OrgSurface } from "@/lib/auth/org-permissions";

let mockRole: OrgRole = vi.hoisted(() => "OWNER");
vi.mock("../../app/dashboard/organization/[orgId]/useOrgRole", async () => {
  const { hasOrgPermission } = await vi.importActual<
    typeof import("../../lib/auth/org-permissions")
  >("../../lib/auth/org-permissions");
  return {
    useOrgRole: () => ({
      can: (surface: OrgSurface) =>
        hasOrgPermission({ role: mockRole }, surface),
    }),
    useRequireOrgAccess: () => ({ allowed: true, isLoading: false }),
  };
});
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: null }),
}));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/dashboard/organization/org-1/settings/tax",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { billingSummarySchema } from "@/app/dashboard/organization/[orgId]/billing/billing-api";
import { InvoicesPanel } from "@/app/dashboard/organization/[orgId]/billing/InvoicesPanel";
import { BillingContactPanel } from "@/app/dashboard/organization/[orgId]/settings/BillingContactPanel";
import { TaxPanel } from "@/app/dashboard/organization/[orgId]/settings/TaxPanel";
import { BillingStep } from "@/components/organization/create-wizard/BillingStep";
import { ORG_ADDRESS_REQUIRED_MESSAGE } from "@/lib/payments/billing/invoice-parties";
import { CreateOrganizationPayloadSchema } from "@/schemas/organizations";
import {
  registeredAddressBody,
  RegisteredAddressSchema,
} from "@/schemas/registered-address";

const NO_ADDRESS = {
  registeredAddressLine1: null,
  registeredAddressLine2: null,
  registeredCity: null,
  registeredRegion: null,
  registeredPostalCode: null,
  registeredCountryCode: null,
};
const TAX = {
  gstin: null,
  gstStateCode: "29",
  gstRegStatus: "UNREGISTERED",
  panLast4: null,
};
const WHOLE_ADDRESS = {
  registeredAddressLine1: "Plot 4, Sarjapur Road",
  registeredAddressLine2: null,
  registeredCity: "Bengaluru",
  registeredRegion: null,
  registeredPostalCode: "560035",
  registeredCountryCode: "IN",
};

let settingsProfile: Record<string, unknown>;
let invoices: unknown[];
/** What the list answers when it is asked for drafts only. */
let drafts: unknown[];
const mockFetch = vi.fn(async function (url: string, init?: RequestInit) {
  return {
    ok: true,
    status: 200,
    json: async () => {
      if (init?.method === "PATCH") return {};
      return url.includes("/settings")
        ? {
            organization: { id: "org-1", name: "Acme", slug: "acme" },
            profile: settingsProfile,
          }
        : {
            data: url.includes("state=draft") ? drafts : invoices,
            meta: { total: invoices.length, page: 1, perPage: 20, years: [] },
          };
    },
  };
});

beforeEach(() => {
  mockRole = "OWNER";
  invoices = [];
  drafts = [];
  settingsProfile = {
    billingEmail: "billing@acme.test",
    paymentTermsDays: 30,
    version: 7,
    dataResidencyRegion: "IN",
    status: "ACTIVE",
    canSponsor: true,
    canHost: false,
    requiresPO: false,
    isPublic: false,
    description: null,
    industry: null,
    website: null,
    directoryType: null,
    streamRecordingRetentionDays: null,
    billingAccount: { fundingSource: "WALLET", creditLimitPaise: null },
    msmeInfo: null,
    taxInfo: { ...TAX, ...NO_ADDRESS },
  };
  mockFetch.mockClear();
  global.fetch = mockFetch as unknown as typeof fetch;
});

const show = (node: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {node}
    </QueryClientProvider>,
  );

const type = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

const patched = () =>
  mockFetch.mock.calls
    .filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body)));

describe("the address in Settings", () => {
  it("sends an owner's Indian address in the shape the route parses", async () => {
    show(<TaxPanel orgId="org-1" />);
    await screen.findByText("Address on your invoices");
    type("Address line 1", " Plot 4, Sarjapur Road ");
    type("City", "Bengaluru");
    type("PIN code", "560 035");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(patched()).toHaveLength(1));
    // The stored GST state wasn't touched, so it isn't sent again.
    const { expectedVersion, ...address } = patched()[0];
    expect(RegisteredAddressSchema.parse(address)).toEqual(WHOLE_ADDRESS);
    expect(expectedVersion).toBe(7);
  });

  it("keeps an unsaved billing email when another setting there is saved", async () => {
    show(<BillingContactPanel orgId="org-1" />);
    await screen.findByLabelText("Send invoices to");
    type("Send invoices to", "accounts@acme.test");
    settingsProfile = { ...settingsProfile, version: 8, requiresPO: true };
    fireEvent.click(
      screen.getByRole("switch", {
        name: "Ask for a purchase order every time",
      }),
    );

    await waitFor(() =>
      expect(patched()).toEqual([{ requiresPO: true, expectedVersion: 7 }]),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("switch", {
          name: "Ask for a purchase order every time",
        }),
      ).toBeChecked(),
    );
    expect(
      screen.getByLabelText<HTMLInputElement>("Send invoices to").value,
    ).toBe("accounts@acme.test");
  });

  it.each([
    [
      "a half-filled address",
      { City: "Bengaluru" },
      "Enter address line 1, the city and the country.",
    ],
    [
      "a five-digit PIN",
      { "Address line 1": "Plot 4", City: "Bengaluru", "PIN code": "56003" },
      "Enter the 6-digit PIN code of the registered address.",
    ],
  ])("refuses %s before sending it", async (_name, typed, message) => {
    show(<TaxPanel orgId="org-1" />);
    await screen.findByText("Address on your invoices");
    Object.entries(typed).forEach(([label, value]) => type(label, value));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(patched()).toHaveLength(0);
  });

  it("asks an export organisation for a country, never an Indian PIN", async () => {
    settingsProfile.dataResidencyRegion = "US";
    show(<TaxPanel orgId="org-1" />);
    await screen.findByText("Address on your invoices");
    expect(screen.getByLabelText("Country")).toBeTruthy();
    expect(screen.queryByLabelText("PIN code")).toBeNull();
    expect(screen.queryByLabelText("State, for GST")).toBeNull();
  });

  it("lets a billing admin read the address but not change it", async () => {
    mockRole = "BILLING_ADMIN";
    settingsProfile.taxInfo = {
      ...TAX,
      ...WHOLE_ADDRESS,
    };
    show(<TaxPanel orgId="org-1" />);
    const city = await screen.findByLabelText<HTMLInputElement>("City");
    expect(city.value).toBe("Bengaluru");
    expect(city.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("the billing contact for a billing admin", () => {
  it("sends only the two fields the role may change, and no purchase-order switch", async () => {
    mockRole = "BILLING_ADMIN";
    settingsProfile.billingAccount = {
      fundingSource: "INVOICE",
      creditLimitPaise: null,
    };
    show(<BillingContactPanel orgId="org-1" />);
    await screen.findByLabelText("Send invoices to");
    type("Send invoices to", "accounts@acme.test");
    type("Days to pay", "45");
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(patched()).toEqual([
        {
          billingEmail: "accounts@acme.test",
          paymentTermsDays: 45,
          expectedVersion: 7,
        },
      ]),
    );
  });
});

describe("the wizard's optional address", () => {
  const step = () => {
    const onNext = vi.fn();
    show(
      <BillingStep
        hostOrgsEnabled={false}
        onNext={onNext}
        onBack={() => {}}
        initialData={{ fundingSource: "WALLET", gstStateCode: "29" }}
      />,
    );
    return onNext;
  };
  const next = () =>
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

  it("can be skipped", async () => {
    const onNext = step();
    next();
    await waitFor(() => expect(onNext).toHaveBeenCalled());
    expect(
      registeredAddressBody(onNext.mock.calls[0][0].registeredAddress),
    ).toBe(null);
  });

  it("must be whole once started, and is what the create payload parses", async () => {
    const onNext = step();
    type("Address line 1", "Plot 4, Sarjapur Road");
    type("City", "Bengaluru");
    next();
    expect(
      await screen.findByText(
        "Enter the 6-digit PIN code of the registered address.",
      ),
    ).toBeTruthy();
    expect(onNext).not.toHaveBeenCalled();

    type("PIN code", "560035");
    next();
    await waitFor(() => expect(onNext).toHaveBeenCalled());
    expect(
      CreateOrganizationPayloadSchema.parse({
        name: "Acme",
        billingEmail: "billing@acme.test",
        canSponsor: true,
        canHost: false,
        ...registeredAddressBody(onNext.mock.calls[0][0].registeredAddress),
      }),
    ).toMatchObject(WHOLE_ADDRESS);
  });
});

describe("Billing when the address is missing", () => {
  const panel = (fundingSource: string, invoiceAddressProblem: string | null) =>
    show(
      <InvoicesPanel
        orgId="org-1"
        canPay
        summary={billingSummarySchema.parse({
          fundingSource,
          monthToDate: { net: 0, paymentCount: 0 },
          outstanding: { amount: 0, invoiceCount: 0 },
          pendingCharges: null,
          invoiceAddressProblem,
          licenseContract: null,
        })}
      />,
    );

  it("says invoices are on hold and links to the form", () => {
    panel("INVOICE", ORG_ADDRESS_REQUIRED_MESSAGE);
    expect(screen.getByText("We can’t send your invoices yet.")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Add the address" })
        .getAttribute("href"),
    ).toBe("/dashboard/organization/org-1/settings/tax");
  });

  it("says invoices are on hold for a held draft older than the page the list shows", async () => {
    // The newest page holds no draft; the draft waiting on the address is older.
    drafts = [
      {
        id: "inv-old",
        invoiceNumber: "INV-2026-0007",
        totalPaise: 118_000,
        outstandingPaise: 118_000,
        status: "DRAFT",
        issuedAt: null,
        dueDate: "2026-12-31T18:30:00.000Z",
        paidAt: null,
      },
    ];
    panel("WALLET", ORG_ADDRESS_REQUIRED_MESSAGE);
    expect(
      await screen.findByText("We can’t send your invoices yet."),
    ).toBeTruthy();
  });

  it("stays quiet when the address is whole, or the organisation is not invoiced", () => {
    panel("INVOICE", null);
    panel("WALLET", ORG_ADDRESS_REQUIRED_MESSAGE);
    expect(screen.queryByText("We can’t send your invoices yet.")).toBeNull();
  });
});
