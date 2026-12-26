/**
 * Before a licence fee is changed or the contract is ended, the page says what
 * the days already used will be invoiced and sends that figure back, so the
 * server can refuse one that is no longer right.
 */
import type { ComponentType } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import ContractPage from "@/app/dashboard/organization/[orgId]/contracts/[contractId]/page";
import RenewContractPage from "@/app/dashboard/organization/[orgId]/contracts/[contractId]/renew/page";
import { licenceBillText } from "@/app/dashboard/organization/[orgId]/contracts/contract-words";
import {
  LicenceBillPaiseSchema,
  SupersedeContractBodySchema,
} from "@/schemas/contracts";

// Next's React has `use`; the installed React 18 does not, so the page's params read is stubbed.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  use: () => ({ orgId: "org-1", contractId: "c-1" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/app/dashboard/organization/[orgId]/useOrgRole", () => ({
  useOrgRole: () => ({ can: () => true, orgActive: true, requiresPO: false }),
  useRequireOrgAccess: () => ({ allowed: true }),
}));

const contract = {
  id: "c-1",
  status: "ACTIVE",
  effectiveFrom: "2026-12-31T18:30:00.000Z",
  effectiveTo: "2099-01-01T00:00:00.000Z",
  paymentTermsDays: 30,
  autoRenew: false,
  signedAt: "2026-12-31T18:30:00.000Z",
  billingAccount: { fundingSource: "LICENSE" },
  purchaseOrder: null,
  subscription: {
    model: "FLAT_FEE",
    cycle: "MONTHLY",
    flatFeePaise: 31_000_000,
    ratePerSeatPaise: null,
    activeSeatCount: 0,
  },
  programs: [],
};
const bill = {
  from: "2026-12-31T18:30:00.000Z",
  lastDay: "2027-01-11T18:30:00.000Z",
  people: null,
  subtotalPaise: 12_000_000,
  taxPaise: 2_160_000,
  totalPaise: 14_160_000,
};

let shown = bill;
let refuse = false;
const sent: Record<string, unknown>[] = [];

beforeEach(() => {
  shown = bill;
  refuse = false;
  sent.length = 0;
  // Radix measures its controls; jsdom has no observer and no viewport.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia = ((query: string) => ({
    matches: true,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown, status = 200) => ({
      ok: status < 300,
      status,
      json: async () => body,
    });
    if (init?.method && init.method !== "GET") {
      sent.push(JSON.parse(String(init.body)));
      if (!refuse) return json({ contract: { id: "c-2" } });
      // The day has turned since the page was opened.
      refuse = false;
      shown = {
        ...bill,
        lastDay: "2027-01-12T18:30:00.000Z",
        totalPaise: 15_340_000,
      };
      return json({ error: "changed", code: "LICENCE_BILL_CHANGED" }, 409);
    }
    if (url.endsWith("/contracts/c-1")) {
      return json({
        contract: { ...contract, locked: true },
        licenceBill: shown,
        blockers: { livePlaces: 0, unpaidInvoices: 0 },
      });
    }
    if (url.endsWith("/contracts")) return json({ data: [contract] });
    return json({ data: [] });
  }) as unknown as typeof fetch;
});

async function show(Page: ComponentType<{ params: Promise<never> }>) {
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Page params={Promise.resolve() as unknown as Promise<never>} />
      </QueryClientProvider>,
    );
  });
}

const FIRST =
  "You’ll be invoiced ₹1,41,600, GST included, for 1 to 12 January 2027 on the old terms.";
const press = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));

async function changeTerms(fee?: string) {
  await show(RenewContractPage as ComponentType<{ params: Promise<never> }>);
  fireEvent.click(
    await screen.findByRole("radio", { name: /Change the terms now/ }),
  );
  if (fee) {
    fireEvent.change(screen.getByLabelText("Fee"), { target: { value: fee } });
  }
}

it("says what a new fee will invoice, sends it, and shows the new amount when it is refused", async () => {
  await changeTerms("620000");
  expect(await screen.findByText(FIRST)).toBeTruthy();

  refuse = true;
  await press("Change terms now");
  expect(
    await screen.findByText(
      "You’ll be invoiced ₹1,53,400, GST included, for 1 to 13 January 2027 on the old terms.",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toMatch(/has just changed/);

  await press("Change terms now");
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(
    sent.map((body) => SupersedeContractBodySchema.parse(body)),
  ).toMatchObject([
    { reason: "AMENDMENT", licenceBillPaise: 14_160_000 },
    { reason: "AMENDMENT", licenceBillPaise: 15_340_000 },
  ]);
});

it("promises and sends no invoice while the fee stays the same", async () => {
  await changeTerms();
  expect(
    await screen.findByText(/The licence fee stays the same/),
  ).toBeTruthy();
  expect(screen.queryByText(/You’ll be invoiced/)).toBeNull();

  await press("Change terms now");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).not.toHaveProperty("licenceBillPaise");
});

it("says what ending the contract will invoice, and sends it", async () => {
  await show(ContractPage as ComponentType<{ params: Promise<never> }>);
  const more = await screen.findByRole("button", { name: "More actions" });
  fireEvent.keyDown(more, { key: "Enter" });
  fireEvent.click(await screen.findByText("End this contract"));
  expect(
    await screen.findByText(
      "You’ll be invoiced ₹1,41,600, GST included, for 1 to 12 January 2027.",
    ),
  ).toBeTruthy();

  await press("End contract");
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toMatchObject({ status: "TERMINATED" });
  expect(LicenceBillPaiseSchema.parse(sent[0].licenceBillPaise)).toBe(
    14_160_000,
  );
});

it.each([
  ["2027-01-11T18:30:00.000Z", "2027-01-11T18:30:00.000Z", "12 January 2027"],
  [
    "2027-01-19T18:30:00.000Z",
    "2027-02-01T18:30:00.000Z",
    "20 January to 2 February 2027",
  ],
  [
    "2026-12-19T18:30:00.000Z",
    "2027-01-01T18:30:00.000Z",
    "20 December 2026 to 2 January 2027",
  ],
])("names the days from %s to %s", (from, lastDay, days) => {
  expect(
    licenceBillText({ from, lastDay, people: null, totalPaise: 100 }, "ending"),
  ).toBe(`You’ll be invoiced ₹1, GST included, for ${days}.`);
});
