/**
 * The registered address an invoice needs can be entered in billing settings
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
}));

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { billingSummarySchema } from "@/app/dashboard/organization/[orgId]/billing/billing-api";
import { InvoicesPanel } from "@/app/dashboard/organization/[orgId]/billing/InvoicesPanel";
import { BillingSettingsPanel } from "@/app/dashboard/organization/[orgId]/settings/BillingSettingsPanel";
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
const mockFetch = vi.fn(async function (url: string, init?: RequestInit) {
  return {
    ok: true,
    status: 200,
    json: async () => {
      if (init?.method === "PATCH") return {};
      return url.includes("/settings")
        ? { profile: settingsProfile }
        : { data: invoices };
    },
  };
});

beforeEach(() => {
  mockRole = "OWNER";
  invoices = [];
  settingsProfile = {
    billingEmail: "billing@acme.test",
    paymentTermsDays: 30,
    version: 7,
    dataResidencyRegion: "IN",
    taxInfo: { gstin: null, gstStateCode: "29", ...NO_ADDRESS },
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

describe("the billing settings address form", () => {
  it("sends an owner's Indian address in the shape the route parses", async () => {
    show(<BillingSettingsPanel orgId="org-1" />);
    await screen.findByText("Registered address");
    type("Address line 1", " Plot 4, Sarjapur Road ");
    type("City", "Bengaluru");
    type("PIN code", "560 035");
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));

    await waitFor(() => expect(patched()).toHaveLength(1));
    const { gstStateCode, expectedVersion, ...address } = patched()[0];
    expect(RegisteredAddressSchema.parse(address)).toEqual(WHOLE_ADDRESS);
    expect({ gstStateCode, expectedVersion }).toEqual({
      gstStateCode: "29",
      expectedVersion: 7,
    });
  });

  it("keeps an unsaved billing email when the address is saved", async () => {
    show(<BillingSettingsPanel orgId="org-1" />);
    await screen.findByText("Registered address");
    type("Billing email", "accounts@acme.test");
    type("Address line 1", "Plot 4, Sarjapur Road");
    type("City", "Bengaluru");
    type("PIN code", "560035");
    settingsProfile = {
      ...settingsProfile,
      version: 8,
      taxInfo: { gstin: null, gstStateCode: "29", ...WHOLE_ADDRESS },
    };
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));

    await waitFor(() =>
      expect(
        mockFetch.mock.calls.filter(([url]) => url.includes("/settings")),
      ).toHaveLength(3),
    );
    // Let the refetched settings render before reading the field.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(
      (screen.getByLabelText("Billing email") as HTMLInputElement).value,
    ).toBe("accounts@acme.test");
  });

  it.each([
    ["an empty form", {}, "Enter address line 1, the city and the country."],
    [
      "a five-digit PIN",
      { "Address line 1": "Plot 4", City: "Bengaluru", "PIN code": "56003" },
      "Enter the 6-digit PIN code of the registered address.",
    ],
  ])("refuses %s before sending it", async (_name, typed, message) => {
    show(<BillingSettingsPanel orgId="org-1" />);
    await screen.findByText("Registered address");
    Object.entries(typed).forEach(([label, value]) => type(label, value));
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(patched()).toHaveLength(0);
  });

  it("asks an export organisation for a country, never an Indian PIN", async () => {
    settingsProfile.dataResidencyRegion = "US";
    show(<BillingSettingsPanel orgId="org-1" />);
    await screen.findByText("Registered address");
    expect(screen.getByLabelText("Country")).toBeTruthy();
    expect(screen.queryByLabelText("PIN code")).toBeNull();
    expect(screen.queryByLabelText("GST state")).toBeNull();
  });

  it("lets a billing admin read the address but not change it", async () => {
    mockRole = "BILLING_ADMIN";
    settingsProfile.taxInfo = {
      gstin: null,
      gstStateCode: "29",
      ...WHOLE_ADDRESS,
    };
    show(<BillingSettingsPanel orgId="org-1" />);
    const city = await screen.findByLabelText<HTMLInputElement>("City");
    expect(city.value).toBe("Bengaluru");
    expect(city.disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save address" })).toBeNull();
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
        moneyMoveBlocked={false}
        moneyMoveReason=""
        summary={{
          data: billingSummarySchema.parse({
            fundingSource,
            monthToDate: { net: 0, paymentCount: 0 },
            outstanding: { amount: 0, invoiceCount: 0 },
            pendingCharges: null,
            paymentTermsDays: 30,
            invoiceAddressProblem,
            licenseContract: null,
          }),
          isPending: false,
          isError: false,
          refetch: () => {},
        }}
      />,
    );

  it("says invoices are on hold and links to the form", () => {
    panel("INVOICE", ORG_ADDRESS_REQUIRED_MESSAGE);
    expect(screen.getByText("Invoices are on hold.")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Open billing settings" })
        .getAttribute("href"),
    ).toBe("/dashboard/organization/org-1/settings/billing");
  });

  it("stays quiet when the address is whole, or the organisation is not invoiced", () => {
    panel("INVOICE", null);
    panel("WALLET", ORG_ADDRESS_REQUIRED_MESSAGE);
    expect(screen.queryByText("Invoices are on hold.")).toBeNull();
  });
});
